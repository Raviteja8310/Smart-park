import { randomBytes, randomUUID } from 'node:crypto';
import { env } from '../config/env.js';
import { createNotification } from '../services/notifications.js';
import { chargeOverstay } from '../overstay/overstay.js';

// Entry and exit rules shared by the QR gate and number-plate recognition. Both run
// inside the caller's transaction with the space and booking rows locked.
export class GateError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
function makeTicketCode() { return `PK${new Date().toISOString().slice(2, 10).replaceAll('-', '')}${randomBytes(3).toString('hex').toUpperCase()}`; }

// Additive: after a valid scan, ask the facility's connected gate (a physical controller or the
// virtual gate in scripts/virtual-gate.mjs) to lift the barrier. Only devices whose adapter has
// reported a heartbeat in the last 30 seconds receive a command, so nothing queues for an
// unplugged gate. The command is created in the same transaction as the entry/exit record.
export async function queueGateOpen(connection, { booking, action, userId }) {
  if (!env.GATE_DEVICE_SERVICE_TOKEN) return { queued: 0, devices: [] };
  const supportColumn = action === 'entry' ? 'supports_entry' : 'supports_exit';
  const [devices] = await connection.execute(
    `SELECT id, device_name FROM gate_devices
      WHERE parking_lot_id = ? AND device_status = 'online' AND ${supportColumn} = TRUE
        AND last_seen_at >= DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 30 SECOND)`,
    [booking.parking_lot_id]
  );
  if (!devices.length) return { queued: 0, devices: [] };
  let plate = '';
  if (booking.vehicle_id) {
    const [vehicles] = await connection.execute('SELECT registration_number FROM vehicles WHERE id = ? LIMIT 1', [booking.vehicle_id]);
    plate = vehicles[0]?.registration_number ?? '';
  }
  const reason = `${action === 'entry' ? 'Entry' : 'Exit'} | ${booking.booking_code} | ${plate || 'Vehicle'} | Space ${booking.slot_code}`.slice(0, 500);
  for (const device of devices) {
    const commandId = randomUUID();
    await connection.execute(
      `INSERT INTO gate_device_commands (id, gate_device_id, parking_lot_id, requested_by_user_id, command_type, reason, status, expires_at)
       VALUES (?, ?, ?, ?, 'open', ?, 'queued', DATE_ADD(UTC_TIMESTAMP(3), INTERVAL 60 SECOND))`,
      [commandId, device.id, booking.parking_lot_id, userId, reason]
    );
    await connection.execute(
      'INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata) VALUES (?, ?, ?, ?, ?)',
      [userId, 'gate_device.command_queued', 'gate_device_command', commandId, JSON.stringify({ deviceId: device.id, commandType: 'open', source: `gate.${action}`, bookingId: booking.id })]
    );
  }
  return { queued: devices.length, devices: devices.map((device) => device.device_name) };
}

/** Checks a paid booking in. actorUserId is null when no person scanned. */
export async function recordEntry(connection, booking, { actorUserId, source }) {
  const [refundRows] = await connection.execute(
    "SELECT id FROM refund_requests WHERE booking_id=? AND status IN ('processing','manual_review') LIMIT 1",
    [booking.id]
  );
  if (refundRows.length) throw new GateError(409, 'REFUND_PROCESSING', 'A refund is being reconciled for this booking. Entry is temporarily blocked; contact the facility operator.');
  const now = Date.now();
      if (booking.status === 'checked_in') throw new GateError(409, 'ALREADY_CHECKED_IN', 'This booking already has a recorded entry. Use the exit action when the vehicle leaves.');
      if (booking.status !== 'confirmed') throw new GateError(409, 'BOOKING_NOT_CONFIRMED', 'Entry is allowed only for a paid and confirmed reservation.');
      const start = new Date(booking.start_at).getTime();
      const end = new Date(booking.end_at).getTime();
      if (booking.facility_status !== 'active') throw new GateError(409, 'FACILITY_NOT_OPEN', 'This facility is not currently accepting vehicles. Contact the operator.');
      if (booking.operational_status !== 'open') throw new GateError(409, 'SLOT_NOT_OPEN', 'The assigned parking space is closed or under maintenance. Contact the operator.');
      if (booking.physical_state === 'occupied') throw new GateError(409, 'SLOT_PHYSICALLY_OCCUPIED', 'The assigned space is currently reported as occupied. Ask the operator to inspect the space before entry.');
      if (now < start - 30 * 60_000) throw new GateError(409, 'ENTRY_TOO_EARLY', 'Entry opens 30 minutes before the reserved start time.');
      if (now > end) throw new GateError(409, 'BOOKING_WINDOW_ENDED', 'The reserved parking interval has ended.');
      const sessionId = randomUUID();
      const ticketCode = makeTicketCode();
      await connection.execute(
        `INSERT INTO parking_sessions (id, booking_id, parking_lot_id, slot_id, vehicle_id, ticket_code, entry_source, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'parked')`,
        [sessionId, booking.id, booking.parking_lot_id, booking.slot_id, booking.vehicle_id, ticketCode, source]
      );
      await connection.execute("UPDATE bookings SET status = 'checked_in' WHERE id = ?", [booking.id]);
      await connection.execute("UPDATE parking_slots SET physical_state = 'occupied', physical_state_updated_at = UTC_TIMESTAMP(3) WHERE id = ?", [booking.slot_id]);
      await connection.execute(
        'INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata) VALUES (?, ?, ?, ?, ?)',
        [actorUserId, 'gate.entry_authorized', 'booking', booking.id, JSON.stringify({ sessionId, ticketCode, lotId: booking.parking_lot_id, slotId: booking.slot_id })]
      );
      await createNotification(connection, {
        userId: booking.user_id, eventType: 'parking.entry_recorded', title: 'Parking entry recorded',
        message: `Your vehicle was checked in at ${booking.parking_lot_name}, space ${booking.slot_code}.`,
        email: { templateKey: 'parking_entry_recorded', idempotencyKey: `parking-entry:${booking.id}`, data: {
          bookingCode: booking.booking_code, lotName: booking.parking_lot_name, slotCode: booking.slot_code
        } }
      });
  return { session: { id: sessionId, ticketCode, status: 'parked', enteredAt: new Date().toISOString() } };
}

/** Checks a vehicle out and charges any overstay. */
export async function recordExit(connection, booking, { actorUserId, afterExit }) {
    if (booking.status !== 'checked_in') throw new GateError(409, 'NOT_CHECKED_IN', 'Exit requires an active parking session created by a valid entry.');
    const [sessions] = await connection.execute(
      "SELECT id, ticket_code, entered_at FROM parking_sessions WHERE booking_id = ? AND status = 'parked' ORDER BY entered_at DESC LIMIT 1 FOR UPDATE",
      [booking.id]
    );
    if (!sessions.length) throw new GateError(409, 'ACTIVE_SESSION_NOT_FOUND', 'No active parking session was found for this booking. Ask an operator to review the record.');
    const session = sessions[0];
    await connection.execute("UPDATE parking_sessions SET status = 'exited', exited_at = UTC_TIMESTAMP() WHERE id = ?", [session.id]);
    await connection.execute("UPDATE bookings SET status = 'completed' WHERE id = ?", [booking.id]);
    await chargeOverstay(connection, booking, new Date(), 'gate');
    // Referral credits are awarded only after a completed session and a verified paid payment.
    await afterExit(connection, booking);
    // A gate exit is not sufficient proof that the bay is physically empty;
    // leave it unknown until the camera or an authorized operator updates it.
    await connection.execute("UPDATE parking_slots SET physical_state = 'unknown', physical_state_updated_at = UTC_TIMESTAMP(3) WHERE id = ?", [booking.slot_id]);
    await connection.execute(
      'INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata) VALUES (?, ?, ?, ?, ?)',
      [actorUserId, 'gate.exit_recorded', 'booking', booking.id, JSON.stringify({ sessionId: session.id, ticketCode: session.ticket_code, lotId: booking.parking_lot_id, slotId: booking.slot_id })]
    );
    await createNotification(connection, {
      userId: booking.user_id, eventType: 'parking.exit_recorded', title: 'Parking session completed',
      message: `Your parking session at ${booking.parking_lot_name}, space ${booking.slot_code}, has been marked complete.`,
      email: { templateKey: 'parking_exit_recorded', idempotencyKey: `parking-exit:${session.id}`, data: {
        bookingCode: booking.booking_code, lotName: booking.parking_lot_name, slotCode: booking.slot_code
      } }
    });
  return { session: { id: session.id, ticketCode: session.ticket_code, status: 'exited', enteredAt: new Date(session.entered_at).toISOString(), exitedAt: new Date().toISOString() } };
}
