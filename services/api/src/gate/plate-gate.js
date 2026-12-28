import { pool } from '../config/database.js';
import { qualifyReferralForCompletedBooking } from '../routes/referrals.routes.js';
import { GateError, queueGateOpen, recordEntry, recordExit } from './gate-actions.js';

/**
 * Checks a recognised vehicle in or out. Exit also finds a checked-in booking that has
 * run past its end, which the normal plate match (time window) would miss.
 */
export async function plateGate({ vehicleId, lotId, bookingId, direction }) {
  let targetId = bookingId;
  if (direction === 'exit') {
    const [[parked]] = await pool.execute("SELECT id FROM bookings WHERE vehicle_id = ? AND parking_lot_id = ? AND status = 'checked_in' ORDER BY start_at DESC LIMIT 1", [vehicleId, lotId]);
    targetId = parked?.id ?? null;
  }
  if (!targetId) return { opened: false, reason: 'NO_BOOKING' };
  const connection = await pool.getConnection();
  try {
    const [[initial]] = await connection.execute('SELECT slot_id FROM bookings WHERE id = ?', [targetId]);
    await connection.beginTransaction();
    await connection.execute('SELECT id FROM parking_slots WHERE id = ? FOR UPDATE', [initial.slot_id]);
    const [[booking]] = await connection.execute(
      `SELECT b.*, l.name AS parking_lot_name, l.city, l.facility_status, s.slot_code, s.operational_status, s.physical_state
         FROM bookings b JOIN parking_lots l ON l.id = b.parking_lot_id JOIN parking_slots s ON s.id = b.slot_id
        WHERE b.id = ? FOR UPDATE`, [targetId]);
    const action = direction;
    if (action === 'entry') await recordEntry(connection, booking, { actorUserId: null, source: 'anpr' });
    else await recordExit(connection, booking, { actorUserId: null, afterExit: qualifyReferralForCompletedBooking });
    await queueGateOpen(connection, { booking, action, userId: null });
    await connection.commit();
    return { opened: true, bookingId: booking.id };
  } catch (error) {
    await connection.rollback().catch(() => {});
    if (error instanceof GateError) return { opened: false, reason: error.code };
    throw error;
  } finally { connection.release(); }
}
