import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../config/database.js';
import { env } from '../config/env.js';
import { requireAuth, requireRole } from '../middleware/authenticate.js';
import { constantTimeStringEqual, sha256Hex, verifySignedTicket } from '../payments/payment-logic.js';
import { qualifyReferralForCompletedBooking } from './referrals.routes.js';
import { GateError, queueGateOpen, recordEntry, recordExit } from '../gate/gate-actions.js';

const router = Router();
const asyncHandler = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
const scanSchema = z.object({
  token: z.string().trim().min(30).max(2048),
  action: z.enum(['entry', 'exit'])
});

function fail(res, status, code, message) { return res.status(status).json({ error: { code, message } }); }

async function requireAssignedGateAccess(connection, user, lotId) {
  if (user.roles.includes('admin')) return;
  const [rows] = await connection.execute(
    'SELECT assignment_role FROM parking_lot_staff WHERE user_id = ? AND parking_lot_id = ?',
    [user.id, lotId]
  );
  const assignments = rows.map((row) => row.assignment_role);
  const allowed = (user.roles.includes('attendant') && assignments.includes('attendant'))
    || (user.roles.includes('operator') && assignments.includes('operator'));
  if (!allowed) throw new GateError(403, 'FACILITY_ACCESS_DENIED', 'You are not assigned to operate the entrance or exit for this parking facility.');
}

router.post('/scan', requireAuth, requireRole('attendant', 'operator', 'admin'), asyncHandler(async (req, res) => {
  const parsed = scanSchema.safeParse(req.body);
  if (!parsed.success) return fail(res, 400, 'VALIDATION_ERROR', parsed.error.issues[0]?.message ?? 'Provide a valid QR ticket and gate action.');
  const { token, action } = parsed.data;
  // Verify the signed token before looking up its booking ID. The stored hash below
  // separately enforces that the token was actually issued for this booking.
  const verified = verifySignedTicket(token, env.QR_SIGNING_SECRET);
  // An expired but correctly signed ticket may be used only to close an already-open
  // parking session. It cannot authorize a new entry.
  const validForRequestedAction = verified.ok || (action === 'exit' && verified.code === 'TICKET_EXPIRED' && verified.bookingId);
  if (!validForRequestedAction) return fail(res, 400, verified.code, verified.code === 'TICKET_EXPIRED' ? 'This QR ticket has expired.' : 'This QR ticket is invalid.');

  const connection = await pool.getConnection();
  try {
    const [initialRows] = await connection.execute('SELECT slot_id FROM bookings WHERE id = ? LIMIT 1', [verified.bookingId]);
    if (!initialRows.length) return fail(res, 404, 'BOOKING_NOT_FOUND', 'No reservation matches this QR ticket.');
    await connection.beginTransaction();
    await connection.execute('SELECT id FROM parking_slots WHERE id = ? FOR UPDATE', [initialRows[0].slot_id]);
    const [bookingRows] = await connection.execute(
      `SELECT b.*, l.name AS parking_lot_name, l.city, l.facility_status, s.slot_code, s.operational_status, s.physical_state
         FROM bookings b JOIN parking_lots l ON l.id = b.parking_lot_id
         JOIN parking_slots s ON s.id = b.slot_id
        WHERE b.id = ? LIMIT 1 FOR UPDATE`,
      [verified.bookingId]
    );
    const booking = bookingRows[0];
    if (!booking || !booking.qr_token_hash || !constantTimeStringEqual(sha256Hex(token), String(booking.qr_token_hash))) {
      throw new GateError(400, 'TICKET_REVOKED', 'This QR ticket is no longer valid.');
    }
    if (booking.booking_code == null || booking.status === 'cancelled') throw new GateError(409, 'BOOKING_INACTIVE', 'This reservation is not active.');
    await requireAssignedGateAccess(connection, req.user, booking.parking_lot_id);

    const result = action === 'entry'
      ? await recordEntry(connection, booking, { actorUserId: req.user.id, source: 'qr' })
      : await recordExit(connection, booking, { actorUserId: req.user.id, afterExit: qualifyReferralForCompletedBooking });
    const gate = await queueGateOpen(connection, { booking, action, userId: req.user.id });
    await connection.commit();
    return res.json({
      success: true, action, gate, session: result.session,
      message: action === 'entry' ? 'Entry authorized. The vehicle has been checked in.' : 'Exit recorded. The parking session is complete.',
      booking: { id: booking.id, bookingCode: booking.booking_code, parkingLotName: booking.parking_lot_name, slotCode: booking.slot_code, status: action === 'entry' ? 'checked_in' : 'completed' },
      ...(action === 'entry' ? { physicalCheckRequired: booking.physical_state === 'unknown' } : {})
    });
  } catch (error) {
    await connection.rollback().catch(() => {});
    if (error instanceof GateError) return fail(res, error.status, error.code, error.message);
    throw error;
  } finally {
    connection.release();
  }
}));

export default router;
