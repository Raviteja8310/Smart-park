import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { pool } from '../config/database.js';
import { requireAuth, requireRole } from '../middleware/authenticate.js';
import { createNotification } from '../services/notifications.js';
import { applyWalletEntry, debtMessage, outstandingDebt, queueHostShare, settleHostShares } from '../wallet/wallet.js';
import { maxSessionEnergy, roundMoney } from '../wallet/wallet-logic.js';

const router = Router();
const asyncHandler = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
const uuidSchema = z.string().uuid();
const chargerSchema = z.object({ parkingLotId: uuidSchema, slotId: z.union([uuidSchema, z.literal('')]).optional().nullable(), chargerName: z.string().trim().min(2).max(120), connectorType: z.enum(['type2','ccs2','bharat_ac001','bharat_dc001','chademo','other']).default('type2'), powerKw: z.coerce.number().finite().min(0.1).max(1000), pricePerKwh: z.coerce.number().finite().min(0).max(100000), quantity: z.coerce.number().int().min(1).max(500).default(1), notes: z.string().trim().max(500).optional().nullable(), hardwareProvider: z.string().trim().max(120).optional().nullable() });
const updateSchema = z.object({ chargerName:z.string().trim().min(2).max(120).optional(), connectorType:z.enum(['type2','ccs2','bharat_ac001','bharat_dc001','chademo','other']).optional(), powerKw:z.coerce.number().finite().min(0.1).max(1000).optional(), pricePerKwh:z.coerce.number().finite().min(0).max(100000).optional(), quantity:z.coerce.number().int().min(1).max(500).optional(), notes:z.string().trim().max(500).nullable().optional(), hardwareProvider:z.string().trim().max(120).nullable().optional(), availabilityStatus:z.enum(['available','maintenance','offline']).optional(), isActive:z.boolean().optional() }).refine(v=>Object.keys(v).length>0,'Provide at least one charger field to update.');
const sessionStartSchema = z.object({ vehicleId:uuidSchema.optional().nullable(), notes:z.string().trim().max(500).optional().nullable() });
const sessionStopSchema = z.object({ energyKwh:z.coerce.number().finite().min(0).max(100000).optional().nullable(), notes:z.string().trim().max(500).optional().nullable() });
function fail(res,status,code,message){return res.status(status).json({error:{code,message}})}
function validationFail(res,parsed){return fail(res,400,'VALIDATION_ERROR',parsed.error.issues[0]?.message??'Check the submitted fields.')}
function isAdmin(user){return user.roles?.includes('admin')}
async function canManageLot(lotId,user,executor=pool){if(isAdmin(user))return true;const [rows]=await executor.execute('SELECT id FROM parking_lots WHERE id=? AND owner_user_id=? LIMIT 1',[lotId,user.id]);return rows.length>0}
async function audit(executor,actorId,action,entityId,metadata={}){await executor.execute('INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata) VALUES (?, ?, ?, ?, ?)',[actorId,action,'ev_charging',entityId??null,JSON.stringify(metadata)])}
function mapCharger(r){return {id:r.id,parkingLotId:r.parking_lot_id,slotId:r.slot_id??null,slotCode:r.slot_code??null,parkingName:r.parking_name,city:r.city,addressLine:r.address_line,ownerUserId:r.owner_user_id,ownerName:r.owner_name??null,chargerName:r.charger_name,connectorType:r.connector_type,powerKw:Number(r.power_kw),pricePerKwh:Number(r.price_per_kwh),quantity:Number(r.quantity),activeSessions:Number(r.active_sessions??0),availabilityStatus:r.availability_status,notes:r.notes??'',hardwareProvider:r.hardware_provider??'',isActive:Boolean(r.is_active),createdAt:r.created_at}}
const chargerSql=`SELECT c.*,ps.slot_code,l.name AS parking_name,l.city,l.address_line,u.full_name AS owner_name,(SELECT COUNT(*) FROM ev_charging_sessions s WHERE s.charger_id=c.id AND s.status='active') AS active_sessions FROM ev_chargers c JOIN parking_lots l ON l.id=c.parking_lot_id JOIN users u ON u.id=c.owner_user_id LEFT JOIN parking_slots ps ON ps.id=c.slot_id`;
router.get('/available',requireAuth,asyncHandler(async(req,res)=>{const [rows]=await pool.execute(`${chargerSql} WHERE c.is_active=TRUE AND c.availability_status='available' AND l.facility_status='active' AND (l.listing_kind='facility' OR l.review_status='approved') ORDER BY l.city,l.name,c.charger_name LIMIT 100`);return res.json({chargers:rows.filter(r=>Number(r.active_sessions)<Number(r.quantity)).map(mapCharger),notice:'Live hardware status is not connected. Charging is billed to your wallet when the owner confirms the energy.'})}));
router.get('/mine',requireAuth,asyncHandler(async(req,res)=>{const where=isAdmin(req.user)?'':'WHERE c.owner_user_id=?';const params=isAdmin(req.user)?[]:[req.user.id];const [rows]=await pool.execute(`${chargerSql} ${where} ORDER BY c.created_at DESC LIMIT 200`,params);return res.json({chargers:rows.map(mapCharger)})}));
router.post('/',requireAuth,requireRole('host','admin'),asyncHandler(async(req,res)=>{const parsed=chargerSchema.safeParse(req.body);if(!parsed.success)return validationFail(res,parsed);const input=parsed.data;if(!await canManageLot(input.parkingLotId,req.user))return fail(res,403,'FORBIDDEN','You can add chargers only to a facility you own.');const [lots]=await pool.execute("SELECT id,owner_user_id FROM parking_lots WHERE id=? AND facility_status IN ('active','draft','pending_approval') LIMIT 1",[input.parkingLotId]);if(!lots.length)return fail(res,404,'PARKING_LOT_NOT_FOUND','The parking facility was not found.');if(input.slotId){const [slots]=await pool.execute('SELECT id FROM parking_slots WHERE id=? AND parking_lot_id=?',[input.slotId,input.parkingLotId]);if(!slots.length)return fail(res,400,'INVALID_SLOT','Choose a parking space in that facility.')}const id=randomUUID();await pool.execute("INSERT INTO ev_chargers (id,parking_lot_id,slot_id,owner_user_id,charger_name,connector_type,power_kw,price_per_kwh,quantity,notes,hardware_provider) VALUES (?,?,?,?,?,?,?,?,?,?,?)",[id,input.parkingLotId,input.slotId||null,lots[0].owner_user_id??req.user.id,input.chargerName,input.connectorType,input.powerKw,input.pricePerKwh,input.quantity,input.notes||null,input.hardwareProvider||null]);await audit(pool,req.user.id,'ev.charger.created',id,{parkingLotId:input.parkingLotId,connectorType:input.connectorType});return res.status(201).json({charger:{id,...input,availabilityStatus:'available',isActive:true,activeSessions:0},message:'Charger inventory added. Live hardware telemetry is not configured automatically.'})}));
router.patch('/:chargerId',requireAuth,requireRole('host','admin'),asyncHandler(async(req,res)=>{const id=uuidSchema.safeParse(req.params.chargerId);if(!id.success)return fail(res,400,'INVALID_ID','The charger identifier is invalid.');const parsed=updateSchema.safeParse(req.body);if(!parsed.success)return validationFail(res,parsed);const [found]=await pool.execute('SELECT id,parking_lot_id FROM ev_chargers WHERE id=? LIMIT 1',[id.data]);if(!found.length)return fail(res,404,'CHARGER_NOT_FOUND','The charger was not found.');if(!await canManageLot(found[0].parking_lot_id,req.user))return fail(res,403,'FORBIDDEN','You cannot manage this charger.');const columns={chargerName:'charger_name',connectorType:'connector_type',powerKw:'power_kw',pricePerKwh:'price_per_kwh',quantity:'quantity',notes:'notes',hardwareProvider:'hardware_provider',availabilityStatus:'availability_status',isActive:'is_active'};const updates=[];const values=[];for(const [key,value] of Object.entries(parsed.data)){updates.push(`${columns[key]}=?`);values.push(value)}await pool.execute(`UPDATE ev_chargers SET ${updates.join(',')} WHERE id=?`,[...values,id.data]);await audit(pool,req.user.id,'ev.charger.updated',id.data,{fields:Object.keys(parsed.data)});return res.json({message:'Charger details updated.'})}));
router.get('/sessions/mine',requireAuth,asyncHandler(async(req,res)=>{const [rows]=await pool.execute(`SELECT s.*,c.charger_name,c.connector_type,c.power_kw,c.price_per_kwh,c.parking_lot_id,l.name AS parking_name,l.city FROM ev_charging_sessions s JOIN ev_chargers c ON c.id=s.charger_id JOIN parking_lots l ON l.id=c.parking_lot_id WHERE s.user_id=? ORDER BY s.created_at DESC LIMIT 100`,[req.user.id]);return res.json({sessions:rows.map(r=>({id:r.id,chargerId:r.charger_id,chargerName:r.charger_name,connectorType:r.connector_type,powerKw:Number(r.power_kw),parkingLotId:r.parking_lot_id,parkingName:r.parking_name,city:r.city,status:r.status,startedAt:r.started_at,endedAt:r.ended_at,energyKwh:r.energy_kwh===null?null:Number(r.energy_kwh),pricePerKwh:Number(r.price_per_kwh_snapshot),estimatedCost:r.estimated_cost===null?null:Number(r.estimated_cost),notes:r.notes??''}))})}));
router.post('/:chargerId/sessions',requireAuth,asyncHandler(async(req,res)=>{const id=uuidSchema.safeParse(req.params.chargerId);if(!id.success)return fail(res,400,'INVALID_ID','The charger identifier is invalid.');const parsed=sessionStartSchema.safeParse(req.body??{});if(!parsed.success)return validationFail(res,parsed);const debt=await outstandingDebt(pool,req.user.id);if(debt)return fail(res,402,'WALLET_DUES',debtMessage(debt));const connection=await pool.getConnection();const sessionId=randomUUID();try{await connection.beginTransaction();const [chargers]=await connection.execute(`${chargerSql} WHERE c.id=? AND c.is_active=TRUE AND c.availability_status='available' AND l.facility_status='active' AND (l.listing_kind='facility' OR l.review_status='approved') LIMIT 1 FOR UPDATE`,[id.data]);const charger=chargers[0];if(!charger){await connection.rollback();return fail(res,404,'CHARGER_UNAVAILABLE','This charger is unavailable or its facility is not approved.')}const [active]=await connection.execute("SELECT COUNT(*) AS total FROM ev_charging_sessions WHERE charger_id=? AND status='active'",[id.data]);if(Number(active[0].total)>=Number(charger.quantity)){await connection.rollback();return fail(res,409,'CHARGER_FULL','All connectors for this charger are currently in use.')}if(parsed.data.vehicleId){const [vehicles]=await connection.execute('SELECT id FROM vehicles WHERE id=? AND owner_user_id=? LIMIT 1',[parsed.data.vehicleId,req.user.id]);if(!vehicles.length){await connection.rollback();return fail(res,400,'INVALID_VEHICLE','Select a vehicle from your own garage.')}}const [ownActive]=await connection.execute("SELECT id FROM ev_charging_sessions WHERE user_id=? AND status='active' LIMIT 1 FOR UPDATE",[req.user.id]);if(ownActive.length){await connection.rollback();return fail(res,409,'ACTIVE_SESSION_EXISTS','Finish your current charging session before starting another.')}await connection.execute("INSERT INTO ev_charging_sessions (id,charger_id,user_id,vehicle_id,status,price_per_kwh_snapshot,notes) VALUES (?,?,?,?,'active',?,?)",[sessionId,id.data,req.user.id,parsed.data.vehicleId||null,charger.price_per_kwh,parsed.data.notes||null]);await audit(connection,req.user.id,'ev.session.started',sessionId,{chargerId:id.data});await connection.commit()}catch(error){await connection.rollback().catch(()=>{});throw error}finally{connection.release()}return res.status(201).json({session:{id:sessionId,chargerId:id.data,status:'active',startedAt:new Date().toISOString(),pricePerKwh:Number((await pool.execute('SELECT price_per_kwh_snapshot FROM ev_charging_sessions WHERE id=?',[sessionId]))[0][0].price_per_kwh_snapshot)},message:'Session record started. This does not remotely switch on a charger; follow the station operator instructions.'})}));
// Ending a session records it. Money moves only when the charger's owner (or an admin) confirms the energy.
router.patch('/sessions/:sessionId/stop', requireAuth, asyncHandler(async (req, res) => finishSession(req, res, { allowActive: true })));
router.post('/sessions/:sessionId/bill', requireAuth, asyncHandler(async (req, res) => finishSession(req, res, { allowActive: false })));
router.get('/sessions/unbilled', requireAuth, requireRole('host', 'admin'), asyncHandler(async (req, res) => {
  const [rows] = await pool.execute(
    `SELECT s.id, s.status, s.started_at, s.ended_at, c.charger_name, u.full_name
       FROM ev_charging_sessions s JOIN ev_chargers c ON c.id = s.charger_id JOIN users u ON u.id = s.user_id
      WHERE s.payment_status = 'unpaid' AND s.status = 'completed'${isAdmin(req.user) ? '' : ' AND c.owner_user_id = ?'}
      ORDER BY s.ended_at DESC LIMIT 100`,
    isAdmin(req.user) ? [] : [req.user.id]
  );
  return res.json({ sessions: rows.map((r) => ({ id: r.id, chargerName: r.charger_name, driverName: r.full_name, startedAt: r.started_at, endedAt: r.ended_at })) });
}));

async function finishSession(req, res, { allowActive }) {
  const id = uuidSchema.safeParse(req.params.sessionId);
  const parsed = sessionStopSchema.safeParse(req.body ?? {});
  if (!id.success) return fail(res, 400, 'INVALID_ID', 'The session identifier is invalid.');
  if (!parsed.success) return validationFail(res, parsed);
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [[session]] = await connection.execute(
      `SELECT s.*, c.owner_user_id, l.owner_user_id AS host_user_id, c.power_kw, c.charger_name, UTC_TIMESTAMP() AS server_now
         FROM ev_charging_sessions s JOIN ev_chargers c ON c.id = s.charger_id JOIN parking_lots l ON l.id = c.parking_lot_id WHERE s.id = ? LIMIT 1 FOR UPDATE`, [id.data]);
    const operator = session && (isAdmin(req.user) || session.owner_user_id === req.user.id);
    if (!session) { await connection.rollback(); return fail(res, 404, 'SESSION_NOT_FOUND', 'The charging session was not found.'); }
    if (!operator && !(allowActive && session.user_id === req.user.id)) { await connection.rollback(); return fail(res, 403, 'FORBIDDEN', 'You cannot change this charging session.'); }
    const unbilled = session.status === 'completed' && session.payment_status === 'unpaid';
    if (!(allowActive && session.status === 'active') && !(operator && unbilled)) { await connection.rollback(); return fail(res, 409, 'SESSION_NOT_ACTIVE', 'This charging session has already ended or been billed.'); }
    const endedAt = session.ended_at ?? session.server_now;
    const energy = parsed.data.energyKwh ?? null;
    const billable = operator && energy !== null;
    if (billable && energy > maxSessionEnergy(session.power_kw, session.started_at, endedAt)) {
      await connection.rollback();
      return fail(res, 422, 'ENERGY_TOO_HIGH', 'That is more energy than this charger could deliver in the session time.');
    }
    const cost = energy === null ? null : roundMoney(energy * Number(session.price_per_kwh_snapshot));
    await connection.execute(
      `UPDATE ev_charging_sessions SET status = 'completed', ended_at = ?, energy_kwh = ?, estimated_cost = ?, notes = COALESCE(?, notes),
         payment_status = ?, paid_at = IF(? = 'paid', UTC_TIMESTAMP(3), NULL) WHERE id = ?`,
      [endedAt, energy, cost, parsed.data.notes ?? null, billable ? 'paid' : 'unpaid', billable ? 'paid' : 'unpaid', id.data]
    );
    // The driver does not pay their own charger.
    if (billable && cost > 0 && session.user_id !== session.owner_user_id) {
      await applyWalletEntry(connection, { userId: session.user_id, currency: 'INR', type: 'ev_charge', amount: -cost, key: `ev:${id.data}`, description: `EV charging ${energy} kWh on ${session.charger_name}` });
      await queueHostShare(connection, { key: `ev:${id.data}`, ownerUserId: session.host_user_id, payerUserId: session.user_id, currency: 'INR', amount: cost, description: `EV charging on ${session.charger_name}` });
      await settleHostShares(connection, session.user_id);
      await createNotification(connection, { userId: session.user_id, eventType: 'billing.ev_charged', title: 'EV charging fee', message: `INR ${cost.toFixed(2)} was charged to your wallet for ${energy} kWh.` });
    }
    await audit(connection, req.user.id, billable ? 'ev.session.billed' : 'ev.session.completed', id.data, { energyKwh: energy, cost });
    await connection.commit();
    return res.json({
      session: { id: id.data, status: 'completed', energyKwh: energy, estimatedCost: cost, pricePerKwh: Number(session.price_per_kwh_snapshot) },
      message: billable ? 'Session billed to the driver’s wallet.' : 'Session ended. The charger owner will confirm the energy and bill it.'
    });
  } catch (error) { await connection.rollback().catch(() => {}); throw error; }
  finally { connection.release(); }
}
export default router;
