import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { pool } from '../config/database.js';
import { env } from '../config/env.js';
import { cameraDeparture, cameraSeesSameCar, chargeOverstay, estimateCharge } from '../overstay/overstay.js';
import { createNotification } from '../services/notifications.js';
import { dispatchPushes } from '../services/push.js';
import { settleHostShares } from '../wallet/wallet.js';

const POLL_MS = Math.max(15000, Number(process.env.OPERATIONS_MONITOR_POLL_MS || 60000));
const GRACE_MINUTES = env.OVERSTAY_GRACE_MINUTES;
let stopping = false;

export async function runOperationsMonitor({ once = false, executor = pool, logger = console } = {}) {
  do {
    try {
      const result = await runOperationsMonitorOnce({ executor, graceMinutes: GRACE_MINUTES });
      logger.info?.(`SmartPark operations scan: overdue=${result.overdue}, newIncidents=${result.newIncidents}, expiredCommands=${result.expiredCommands}`);
      if (once) return result;
    } catch (error) {
      logger.error?.('SmartPark operations monitor scan failed:', error?.code ?? error?.message ?? 'unknown error');
      if (once) throw error;
    }
    if (!once) await delay(POLL_MS);
  } while (!stopping);
}

export async function runOperationsMonitorOnce({ executor = pool, graceMinutes = GRACE_MINUTES } = {}) {
  // Overdue = past the booked end plus grace, and either scanned in at the gate and not out,
  // or paid but never scanned (then only the camera can show that the car is there).
  const [candidates] = await executor.execute(
    `SELECT b.id,b.booking_code,b.user_id,b.parking_lot_id,b.slot_id,b.status,b.start_at,b.end_at,b.currency,b.pricing_snapshot,
            s.id AS session_id,p.physical_state,l.name AS lot_name,l.owner_user_id
       FROM bookings b
       JOIN parking_slots p ON p.id=b.slot_id
       JOIN parking_lots l ON l.id=b.parking_lot_id
       LEFT JOIN parking_sessions s ON s.booking_id=b.id AND s.status='parked'
       LEFT JOIN overstay_incidents oi ON oi.booking_id=b.id
      WHERE ((b.status='checked_in' AND s.id IS NOT NULL)
             OR (b.status='confirmed' AND (oi.status='active' OR b.end_at > DATE_SUB(UTC_TIMESTAMP(),INTERVAL 1 DAY))))
        AND b.end_at < DATE_SUB(UTC_TIMESTAMP(),INTERVAL ? MINUTE)
      ORDER BY b.end_at ASC LIMIT 1000`, [graceMinutes]);

  let overdue = 0;
  let newIncidents = 0;
  let charged = 0;
  const activeSessionIds = [];
  for (const row of candidates) {
    const departedAt = await cameraDeparture(executor, row);
    if (departedAt) {
      if (await closeDeparted(executor, row, departedAt)) charged += 1;
      continue;
    }
    if (!row.session_id && !(await cameraSeesSameCar(executor, row))) continue;
    overdue += 1;
    if (row.session_id) activeSessionIds.push(row.session_id);
    const detectedBy = row.physical_state === 'occupied' ? 'camera' : 'gate';
    const charge = estimateCharge(row, new Date());
    const [insertResult] = await executor.execute(
      `INSERT IGNORE INTO overstay_incidents (id,session_id,booking_id,parking_lot_id,slot_id,status,detected_by,grace_minutes,minutes_overdue,charge_amount)
       VALUES (?,?,?,?,?,'active',?,?,?,?)`,
      [randomUUID(),row.session_id,row.id,row.parking_lot_id,row.slot_id,detectedBy,graceMinutes,charge.minutesOverdue,charge.amount]);
    const isNew = Number(insertResult.affectedRows) === 1;
    if (isNew) newIncidents += 1;
    await executor.execute(
      `UPDATE overstay_incidents SET status='active',detected_by=?,grace_minutes=?,minutes_overdue=?,charge_amount=?,last_observed_at=UTC_TIMESTAMP(3),resolved_at=NULL,resolved_by_user_id=NULL,resolution_note=NULL
        WHERE booking_id=? AND status<>'manual_review' AND charged_at IS NULL`,
      [detectedBy,graceMinutes,charge.minutesOverdue,charge.amount,row.id]);
    await executor.execute(
      `INSERT INTO operational_alerts (id,fingerprint,parking_lot_id,source_type,source_id,alert_type,severity,title,message,status,condition_active)
       VALUES (?,?,?,'booking',?,'overstay_detected',?,?,?,'open',TRUE)
       ON DUPLICATE KEY UPDATE last_seen_at=UTC_TIMESTAMP(3),severity=VALUES(severity),title=VALUES(title),message=VALUES(message),
         status=IF(status='resolved','open',status),condition_active=TRUE`,
      [randomUUID(),`overstay:${row.id}`,row.parking_lot_id,row.id,charge.minutesOverdue>=30?'critical':'warning',
       'Vehicle overstay detected',`Booking ${row.booking_code} at ${row.lot_name} is ${charge.minutesOverdue} minutes past the reserved end time. Estimated fee ${row.currency} ${charge.amount.toFixed(2)}, charged to the driver's wallet when the vehicle leaves.`]);
    if (isNew) {
      const notify = [...new Set([row.owner_user_id, row.user_id].filter(Boolean))];
      await Promise.all(notify.map((userId) => createNotification(executor, {
        userId, eventType: 'operations.overstay_detected', title: 'Vehicle overstay detected',
        message: `Booking ${row.booking_code} at ${row.lot_name} is past its reserved end time. An overstay fee is charged to the wallet when the vehicle leaves.`
      })));
    }
  }

  // Close incidents when the stay ended or the reservation was extended.
  await executor.execute(
    `UPDATE overstay_incidents oi
       LEFT JOIN bookings b ON b.id=oi.booking_id
        SET oi.status='resolved',oi.resolved_at=COALESCE(oi.resolved_at,UTC_TIMESTAMP(3)),oi.last_observed_at=UTC_TIMESTAMP(3),
            oi.resolution_note=COALESCE(oi.resolution_note,IF(b.status='completed','Session ended','Reservation no longer overdue'))
      WHERE oi.status='active' AND (b.id IS NULL OR b.status NOT IN ('checked_in','confirmed') OR b.end_at>=DATE_SUB(UTC_TIMESTAMP(),INTERVAL ? MINUTE))`,
    [graceMinutes]);
  await executor.execute(
    `UPDATE operational_alerts a JOIN overstay_incidents oi ON a.source_id IN (oi.booking_id,oi.session_id)
        SET a.status='resolved',a.condition_active=FALSE,a.resolved_at=COALESCE(a.resolved_at,UTC_TIMESTAMP()),a.last_seen_at=UTC_TIMESTAMP(3)
      WHERE a.alert_type='overstay_detected' AND oi.status='resolved' AND a.status<>'resolved'`);
  const [expired] = await executor.execute(
    `UPDATE gate_device_commands SET status='expired',failure_message='Command expired before delivery',completed_at=UTC_TIMESTAMP(3)
      WHERE status='queued' AND expires_at<=UTC_TIMESTAMP(3)`);
  const noShows = await closeNoShows(executor);
  await settlePendingShares(executor);
  await dispatchPushes(executor);
  return { noShows, overdue, newIncidents, charged, expiredCommands: Number(expired.affectedRows || 0), activeSessionIds };
}

/** Closes paid bookings nobody used: no gate entry, no camera sighting, no overstay. The payment is kept. */
async function closeNoShows(executor) {
  const [rows] = await executor.execute(
    `SELECT b.id, b.user_id, b.booking_code, b.end_at > DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 DAY) AS recent
       FROM bookings b
      WHERE b.status = 'confirmed' AND b.end_at < DATE_SUB(UTC_TIMESTAMP(), INTERVAL ? MINUTE)
        AND NOT EXISTS (SELECT 1 FROM parking_sessions s WHERE s.booking_id = b.id)
        AND NOT EXISTS (SELECT 1 FROM overstay_incidents oi WHERE oi.booking_id = b.id)
        AND NOT EXISTS (SELECT 1 FROM occupancy_events e WHERE e.slot_id = b.slot_id AND e.observed_state = 'occupied'
                         AND e.observed_at BETWEEN DATE_SUB(b.start_at, INTERVAL 15 MINUTE) AND b.end_at)
      LIMIT 500`, [env.NO_SHOW_AFTER_MINUTES]);
  let closed = 0;
  for (const row of rows) {
    const [result] = await executor.execute("UPDATE bookings SET status = 'no_show', qr_token_hash = NULL WHERE id = ? AND status = 'confirmed'", [row.id]);
    if (!result.affectedRows) continue;
    closed += 1;
    if (Number(row.recent)) await createNotification(executor, { userId: row.user_id, eventType: 'booking.no_show', title: 'Booking marked as no-show', message: `Booking ${row.booking_code} ended without an entry being recorded. No refund applies.` });
  }
  return closed;
}

/** Owners are paid for overstays and charging once the driver no longer owes money. */
async function settlePendingShares(executor) {
  const [payers] = await executor.execute('SELECT DISTINCT payer_user_id FROM host_shares WHERE paid_at IS NULL LIMIT 200');
  for (const { payer_user_id: payerId } of payers) {
    const connection = await executor.getConnection();
    try {
      await connection.beginTransaction();
      await settleHostShares(connection, payerId);
      await connection.commit();
    } catch (error) {
      await connection.rollback().catch(() => {});
      throw error;
    } finally { connection.release(); }
  }
}

/** The camera saw the car leave: end the stay and charge for the time past the booking. */
async function closeDeparted(executor, row, departedAt) {
  const connection = await executor.getConnection();
  try {
    await connection.beginTransaction();
    await connection.execute('SELECT id FROM parking_slots WHERE id=? FOR UPDATE', [row.slot_id]);
    const [[booking]] = await connection.execute('SELECT * FROM bookings WHERE id=? FOR UPDATE', [row.id]);
    // A gate exit or another monitor may have finished this booking in the meantime.
    if (!booking || booking.status !== row.status) { await connection.rollback(); return false; }
    const charge = await chargeOverstay(connection, booking, departedAt, 'camera');
    // A car that never scanned in and left within the grace period stays as it was.
    if (charge.amount <= 0 && !row.session_id) { await connection.rollback(); return false; }
    if (row.session_id) await connection.execute("UPDATE parking_sessions SET status='exited',exited_at=? WHERE id=? AND status='parked'", [departedAt, row.session_id]);
    await connection.execute("UPDATE bookings SET status='completed' WHERE id=?", [row.id]);
    await connection.execute(
      'INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata) VALUES (NULL, ?, ?, ?, ?)',
      ['camera.exit_recorded', 'booking', row.id, JSON.stringify({ departedAt: departedAt.toISOString(), charged: charge.amount })]);
    await connection.commit();
    return charge.amount > 0;
  } catch (error) {
    await connection.rollback().catch(() => {});
    throw error;
  } finally {
    connection.release();
  }
}

export function startOverstayMonitor(executor = pool, logger = console) {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await runOperationsMonitorOnce({ executor });
    }
    catch (error) { logger.error?.('Overstay scan failed:', error?.code ?? error?.message ?? 'unknown error'); }
    finally { running = false; }
  }, POLL_MS);
  timer.unref();
  return () => clearInterval(timer);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const once = process.argv.includes('--once');
  process.on('SIGTERM', () => { stopping = true; });
  process.on('SIGINT', () => { stopping = true; });
  runOperationsMonitor({ once }).then(async () => { await pool.end(); process.exitCode = 0; }).catch(async (error) => {
    console.error('SmartPark operations monitor stopped:', error?.code ?? error?.message ?? 'unknown error');
    await pool.end().catch(() => {}); process.exitCode = 1;
  });
}
