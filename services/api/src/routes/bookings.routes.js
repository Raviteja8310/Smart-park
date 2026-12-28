import { Router } from 'express';
import { randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import QRCode from 'qrcode';
import { canPurchaseParking, env } from '../config/env.js';
import { createBookingTicket } from '../tickets/ticket.js';
import { constantTimeStringEqual } from '../payments/payment-logic.js';
import { pool } from '../config/database.js';
import { requireAuth } from '../middleware/authenticate.js';
import { calculateBestQuote, isWithinOperatingHours, isWithinWeeklyAvailability, mapBookingRow, toMysqlUtc, validateBookingInterval } from '../bookings/pricing.js';
import { createNotification } from '../services/notifications.js';
import { validatePromo } from './promotions.routes.js';
import { applyWalletEntry, debtMessage, InsufficientWalletBalance, outstandingDebt, queueHostShare, settleHostShares } from '../wallet/wallet.js';
import { cancellationRefund, passCovers, roundMoney } from '../wallet/wallet-logic.js';

const router = Router();
const asyncHandler = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
const idSchema = z.string().uuid();
const bookingInputSchema = z.object({
  slotId: idSchema,
  startAt: z.string().datetime({ offset: true }),
  endAt: z.string().datetime({ offset: true }),
  vehicleId: idSchema.nullable().optional(),
  promoCode: z.string().trim().max(32).optional().nullable()
});
const listQuerySchema = z.object({
  status: z.enum(['held', 'pending_payment', 'confirmed', 'checked_in', 'completed', 'cancelled', 'expired', 'payment_failed', 'no_show']).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30)
});

class BookingError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function fail(res, status, code, message, details) {
  return res.status(status).json({ error: { code, message, ...(details ? { details } : {}) } });
}
function validationFail(res, parsed) {
  return fail(res, 400, 'VALIDATION_ERROR', parsed.error.issues[0]?.message ?? 'Check the submitted fields.');
}
function parseInterval(startAt, endAt) {
  const interval = validateBookingInterval(startAt, endAt);
  if (!interval.ok) throw new BookingError(400, interval.code, interval.message);
  return interval;
}
function bookingCode() {
  const day = new Date().toISOString().slice(2, 10).replaceAll('-', '');
  return `SP${day}${randomBytes(3).toString('hex').toUpperCase()}`;
}
function assertBookingPurchaseAllowed(user) {
  if (!canPurchaseParking(user)) {
    throw new BookingError(403, 'DRIVER_BOOKINGS_DISABLED', 'Online parking booking is temporarily unavailable. You can still browse parking spaces.');
  }
}

async function getSlotContext(executor, slotId, lock = false) {
  const [rows] = await executor.execute(
    `SELECT s.id AS slot_id, s.parking_lot_id, s.zone_id, s.slot_code,
            s.vehicle_type AS slot_vehicle_type, s.operational_status, s.physical_state,
            s.physical_state_updated_at, s.covered, s.accessible,
            l.name AS parking_lot_name, l.city, l.currency, l.timezone, l.listing_kind,
            l.opening_time, l.closing_time, l.facility_status
       FROM parking_slots s
       JOIN parking_lots l ON l.id = s.parking_lot_id
      WHERE s.id = ? LIMIT 1${lock ? ' FOR UPDATE' : ''}`,
    [slotId]
  );
  if (!rows.length) throw new BookingError(404, 'SLOT_NOT_FOUND', 'The selected parking space was not found.');
  const slot = rows[0];
  if (slot.facility_status !== 'active') throw new BookingError(409, 'FACILITY_UNAVAILABLE', 'This parking facility is not currently accepting reservations.');
  if (slot.operational_status !== 'open') throw new BookingError(409, 'SLOT_UNAVAILABLE', 'This parking space is closed or under maintenance.');
  return slot;
}

async function assertVehicle(executor, userId, vehicleId, slotVehicleType) {
  if (!vehicleId) return null;
  const [rows] = await executor.execute(
    'SELECT id, vehicle_type, registration_number FROM vehicles WHERE id = ? AND owner_user_id = ? LIMIT 1',
    [vehicleId, userId]
  );
  if (!rows.length) throw new BookingError(400, 'VEHICLE_NOT_FOUND', 'Choose a vehicle registered to your account.');
  const vehicle = rows[0];
  if (slotVehicleType !== 'any' && vehicle.vehicle_type !== slotVehicleType) {
    throw new BookingError(409, 'VEHICLE_NOT_COMPATIBLE', `This space is configured for ${slotVehicleType} vehicles.`);
  }
  return vehicle;
}

async function getPriceRows(executor, slotId, lotId, currency, startAt, endAt) {
  const startMysql = toMysqlUtc(startAt);
  const endMysql = toMysqlUtc(endAt);
  const [rows] = await executor.execute(
    `SELECT id, parking_lot_id, slot_id, rate_type, amount, currency, service_fee, tax_rate_percent, valid_from, valid_until, created_at
       FROM pricing_rules
      WHERE parking_lot_id = ?
        AND currency = ?
        AND (slot_id = ? OR slot_id IS NULL)
        AND is_active = TRUE
        AND (valid_from IS NULL OR valid_from <= ?)
        AND (valid_until IS NULL OR valid_until >= ?)
      ORDER BY CASE WHEN slot_id = ? THEN 0 ELSE 1 END,
               COALESCE(valid_from, '1000-01-01 00:00:00') DESC,
               created_at DESC`,
    [lotId, currency, slotId, startMysql, endMysql, slotId]
  );
  return rows;
}

/** A paid monthly pass covers one stay of up to 24 hours at a time. */
async function findCoveringPass(executor, userId, slot, interval) {
  const [passes] = await executor.execute(
    `SELECT id, DATE_FORMAT(start_date, '%Y-%m-%d') AS startDate, DATE_FORMAT(end_date, '%Y-%m-%d') AS endDate
       FROM parking_subscriptions WHERE user_id = ? AND parking_lot_id = ? AND status = 'approved' AND payment_status = 'paid'`,
    [userId, slot.parking_lot_id]
  );
  const pass = passes.find((item) => passCovers(item, interval.start, interval.end, slot.timezone || 'UTC'));
  if (!pass) return null;
  const [overlap] = await executor.execute(
    `SELECT id FROM bookings WHERE user_id = ? AND parking_lot_id = ? AND status IN ('confirmed','checked_in') AND start_at < ? AND end_at > ? LIMIT 1`,
    [userId, slot.parking_lot_id, toMysqlUtc(interval.end), toMysqlUtc(interval.start)]
  );
  return overlap.length ? null : pass.id;
}

async function makeQuote(executor, userId, input, options = {}) {
  const interval = parseInterval(input.startAt, input.endAt);
  const slot = options.slotContext ?? await getSlotContext(executor, input.slotId, false);
  await assertVehicle(executor, userId, input.vehicleId ?? null, slot.slot_vehicle_type);
  if (slot.listing_kind === 'shared_space') {
    const [scheduleRows] = await executor.execute(
      'SELECT weekday, is_available, opens_at, closes_at FROM parking_availability_rules WHERE parking_lot_id = ? ORDER BY weekday',
      [slot.parking_lot_id]
    );
    if (!isWithinWeeklyAvailability(interval.start, interval.end, scheduleRows, slot.timezone || 'UTC')) {
      throw new BookingError(422, 'OUTSIDE_LISTING_AVAILABILITY', 'The selected arrival or departure time is outside the host’s published weekly availability.');
    }
  } else if (!isWithinOperatingHours(interval.start, interval.end, slot.opening_time, slot.closing_time, slot.timezone || 'UTC')) {
    throw new BookingError(422, 'OUTSIDE_OPERATING_HOURS', 'The selected time interval does not fit within this facility’s operating hours.');
  }
  const [conflicts] = await executor.execute(
    `SELECT id FROM bookings
      WHERE slot_id = ? AND start_at < ? AND end_at > ?
        AND (
          status IN ('confirmed','checked_in')
          OR (status IN ('held','pending_payment') AND hold_expires_at > UTC_TIMESTAMP())
        )
      LIMIT 1`,
    [input.slotId, toMysqlUtc(interval.end), toMysqlUtc(interval.start)]
  );
  if (conflicts.length) throw new BookingError(409, 'BOOKING_CONFLICT', 'That space has another active reservation overlapping your selected time. Choose another time or space.');

  // The live physical state is used for near-term reservations only. For a
  // later start time, interval conflicts are authoritative; a current camera
  // observation does not prove the space will remain occupied at that future time.
  const minutesUntilStart = (interval.start.getTime() - Date.now()) / 60_000;
  if (minutesUntilStart < 30 && slot.physical_state !== 'empty') {
    throw new BookingError(409, 'PHYSICAL_STATE_UNAVAILABLE', 'This space is not confirmed empty for a near-term booking. Choose a later time or another space.');
  }

  const rateRows = await getPriceRows(executor, input.slotId, slot.parking_lot_id, slot.currency, interval.start, interval.end);
  const quote = calculateBestQuote(rateRows, interval.durationMinutes);
  if (!quote) {
    throw new BookingError(422, 'PRICING_NOT_CONFIGURED', 'This facility has no active pricing rule that covers the entire requested booking interval.');
  }
  let appliedPromo = null;
  const promoCode = String(input.promoCode ?? '').trim().toUpperCase();
  if (promoCode) {
    const [promoRows] = await executor.execute('SELECT * FROM promo_codes WHERE code = ? LIMIT 1 FOR UPDATE', [promoCode]);
    if (!promoRows.length) throw new BookingError(422, 'PROMO_NOT_FOUND', 'This promotion code is not available.');
    const validation = await validatePromo(executor, promoRows[0], userId, quote.baseAmount, quote.currency);
    if (!validation.ok) throw new BookingError(422, validation.code, validation.message);
    const discountAmount = validation.discountAmount;
    quote.discountAmount = discountAmount;
    quote.taxAmount = Math.round((Math.max(0, quote.baseAmount - discountAmount) + quote.serviceFee) * quote.taxRatePercent / 100 * 100) / 100;
    quote.totalAmount = Math.max(0, Math.round((quote.baseAmount - discountAmount + quote.serviceFee + quote.taxAmount) * 100) / 100);
    appliedPromo = { id: promoRows[0].id, code: promoRows[0].code, description: promoRows[0].description, discountAmount };
    quote.promotion = appliedPromo;
  }
  const passId = await findCoveringPass(executor, userId, slot, interval);
  if (passId) {
    Object.assign(quote, { passId, discountAmount: quote.baseAmount, serviceFee: 0, taxAmount: 0, totalAmount: 0, promotion: undefined });
    appliedPromo = null;
  }
  return {
    slot: {
      id: slot.slot_id,
      code: slot.slot_code,
      parkingLotId: slot.parking_lot_id,
      parkingLotName: slot.parking_lot_name,
      city: slot.city,
      vehicleType: slot.slot_vehicle_type,
      physicalState: slot.physical_state,
      covered: Boolean(slot.covered),
      accessible: Boolean(slot.accessible)
    },
    interval: { startAt: interval.start.toISOString(), endAt: interval.end.toISOString(), durationMinutes: interval.durationMinutes },
    quote
  };
}

async function fetchBooking(executor, bookingId, userId, isAdmin = false, lock = false) {
  const [rows] = await executor.execute(
    `SELECT b.*, l.name AS parking_lot_name, l.city, s.slot_code, v.registration_number
       FROM bookings b
       JOIN parking_lots l ON l.id = b.parking_lot_id
       JOIN parking_slots s ON s.id = b.slot_id
       LEFT JOIN vehicles v ON v.id = b.vehicle_id
      WHERE b.id = ?${isAdmin ? '' : ' AND b.user_id = ?'}
      LIMIT 1${lock ? ' FOR UPDATE' : ''}`,
    isAdmin ? [bookingId] : [bookingId, userId]
  );
  return rows[0] ?? null;
}

router.post('/quote', requireAuth, asyncHandler(async (req, res) => {
  try { assertBookingPurchaseAllowed(req.user); } catch (error) { return fail(res, error.status, error.code, error.message); }
  const parsed = bookingInputSchema.safeParse(req.body);
  if (!parsed.success) return validationFail(res, parsed);
  try {
    const result = await makeQuote(pool, req.user.id, parsed.data);
    return res.json(result);
  } catch (error) {
    if (error instanceof BookingError) return fail(res, error.status, error.code, error.message);
    throw error;
  }
}));

router.get('/capabilities', requireAuth, (req, res) => {
  return res.json({ canPurchaseParking: canPurchaseParking(req.user), message: canPurchaseParking(req.user) ? null : 'Online parking booking is temporarily unavailable. You can still browse parking spaces.' });
});

router.post('/', requireAuth, asyncHandler(async (req, res, next) => {
  try { assertBookingPurchaseAllowed(req.user); } catch (error) { return fail(res, error.status, error.code, error.message); }
  const parsed = bookingInputSchema.safeParse(req.body);
  if (!parsed.success) return validationFail(res, parsed);
  const input = parsed.data;
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const debt = await outstandingDebt(connection, req.user.id);
    if (debt) throw new BookingError(402, 'WALLET_DUES', debtMessage(debt));
    // Locking the inventory row serializes competing holds for this exact slot.
    const slot = await getSlotContext(connection, input.slotId, true);
    const interval = parseInterval(input.startAt, input.endAt);
    await connection.execute(
      `UPDATE bookings SET status = 'expired'
        WHERE slot_id = ? AND status IN ('held','pending_payment')
          AND hold_expires_at IS NOT NULL AND hold_expires_at <= UTC_TIMESTAMP()`,
      [input.slotId]
    );
    const [conflicts] = await connection.execute(
      `SELECT id FROM bookings
        WHERE slot_id = ? AND start_at < ? AND end_at > ?
          AND (
            status IN ('confirmed','checked_in')
            OR (status IN ('held','pending_payment') AND hold_expires_at > UTC_TIMESTAMP())
          )
        LIMIT 1 FOR UPDATE`,
      [input.slotId, toMysqlUtc(interval.end), toMysqlUtc(interval.start)]
    );
    if (conflicts.length) throw new BookingError(409, 'BOOKING_CONFLICT', 'That space has another active reservation overlapping your selected time. Choose another time or space.');

    const quoteResult = await makeQuote(connection, req.user.id, input, { slotContext: slot });
    const bookingId = randomUUID();
    const code = bookingCode();
    const holdMinutes = 10;
    const quote = quoteResult.quote;
    await connection.execute(
      `INSERT INTO bookings
        (id, booking_code, user_id, parking_lot_id, slot_id, vehicle_id, start_at, end_at,
         status, hold_expires_at, currency, base_amount, service_fee, tax_amount, discount_amount,
         total_amount, pricing_snapshot)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'held', DATE_ADD(UTC_TIMESTAMP(), INTERVAL ${holdMinutes} MINUTE), ?, ?, ?, ?, ?, ?, ?)`,
      [bookingId, code, req.user.id, slot.parking_lot_id, input.slotId, input.vehicleId ?? null,
        toMysqlUtc(interval.start), toMysqlUtc(interval.end), quote.currency, quote.baseAmount,
        quote.serviceFee, quote.taxAmount, quote.discountAmount, quote.totalAmount, JSON.stringify(quote)]
    );
    if (quote.promotion?.id) {
      await connection.execute(`INSERT INTO promo_redemptions (id, promo_code_id, user_id, booking_id, discount_amount, status, expires_at) VALUES (?, ?, ?, ?, ?, 'reserved', DATE_ADD(UTC_TIMESTAMP(), INTERVAL ${holdMinutes} MINUTE))`, [randomUUID(), quote.promotion.id, req.user.id, bookingId, quote.discountAmount]);
    }
    await connection.execute(
      'INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata) VALUES (?, ?, ?, ?, ?)',
      [req.user.id, 'booking.hold_created', 'booking', bookingId, JSON.stringify({ slotId: input.slotId, bookingCode: code, holdMinutes })]
    );
    await createNotification(connection, {
      userId: req.user.id, eventType: 'booking.hold_created', title: 'Parking space temporarily held',
      message: `${slot.parking_lot_name}, space ${slot.slot_code} is held for 10 minutes. Complete checkout before the hold expires.`,
      email: { templateKey: 'booking_hold_created', idempotencyKey: `booking-hold-created:${bookingId}`, data: {
        bookingCode: code, lotName: slot.parking_lot_name, slotCode: slot.slot_code,
        startAt: interval.start.toISOString(), endAt: interval.end.toISOString(), holdMinutes
      } }
    });
    if (quote.passId) {
      const ticket = createBookingTicket({ id: bookingId, end_at: interval.end }, env.QR_SIGNING_SECRET);
      await connection.execute("UPDATE bookings SET status = 'confirmed', hold_expires_at = NULL, qr_token_hash = ? WHERE id = ?", [ticket.tokenHash, bookingId]);
      await connection.execute(
        `INSERT INTO payments (id, booking_id, provider, provider_payment_id, amount, currency, status, idempotency_key, verified_at)
         VALUES (?, ?, 'pass', ?, 0, ?, 'paid', ?, UTC_TIMESTAMP())`,
        [randomUUID(), bookingId, `pass_${bookingId}`, quote.currency, `pass:${bookingId}`]
      );
      const confirmed = await fetchBooking(connection, bookingId, req.user.id, false, false);
      await connection.commit();
      return res.status(201).json({ booking: mapBookingRow(confirmed), holdMinutes: 0, message: 'Booked with your monthly pass. No payment is needed; your QR ticket is ready.' });
    }
    const row = await fetchBooking(connection, bookingId, req.user.id, false, false);
    await connection.commit();
    return res.status(201).json({ booking: mapBookingRow(row), holdMinutes, message: 'A temporary reservation hold was created. Payment is not yet completed.' });
  } catch (error) {
    await connection.rollback().catch(() => {});
    if (error instanceof BookingError) return fail(res, error.status, error.code, error.message);
    return next(error);
  } finally {
    connection.release();
  }
}));

router.get('/mine', requireAuth, asyncHandler(async (req, res) => {
  const parsed = listQuerySchema.safeParse(req.query);
  if (!parsed.success) return validationFail(res, parsed);
  await pool.execute(
    `UPDATE bookings SET status = 'expired'
      WHERE user_id = ? AND status IN ('held','pending_payment')
        AND hold_expires_at IS NOT NULL AND hold_expires_at <= UTC_TIMESTAMP()`,
    [req.user.id]
  );
  const conditions = ['b.user_id = ?'];
  const params = [req.user.id];
  if (parsed.data.status) { conditions.push('b.status = ?'); params.push(parsed.data.status); }
  params.push(parsed.data.limit);
  const [rows] = await pool.execute(
    `SELECT b.*, l.name AS parking_lot_name, l.city, s.slot_code, v.registration_number
       FROM bookings b
       JOIN parking_lots l ON l.id = b.parking_lot_id
       JOIN parking_slots s ON s.id = b.slot_id
       LEFT JOIN vehicles v ON v.id = b.vehicle_id
      WHERE ${conditions.join(' AND ')}
      ORDER BY b.created_at DESC LIMIT ?`,
    params
  );
  return res.json({ bookings: rows.map(mapBookingRow), count: rows.length });
}));

router.get('/:bookingId/ticket', requireAuth, asyncHandler(async (req, res) => {
  const parsedId = idSchema.safeParse(req.params.bookingId);
  if (!parsedId.success) return fail(res, 400, 'INVALID_ID', 'The booking identifier is invalid.');
  const [rows] = await pool.execute(
    `SELECT b.id, b.booking_code, b.user_id, b.status, b.start_at, b.end_at, b.qr_token_hash,
            l.name AS parking_lot_name, l.city, s.slot_code
       FROM bookings b JOIN parking_lots l ON l.id = b.parking_lot_id
       JOIN parking_slots s ON s.id = b.slot_id
      WHERE b.id = ? AND b.user_id = ? LIMIT 1`,
    [parsedId.data, req.user.id]
  );
  const booking = rows[0];
  if (!booking) return fail(res, 404, 'BOOKING_NOT_FOUND', 'The booking was not found.');
  if (!['confirmed', 'checked_in'].includes(booking.status) || !booking.qr_token_hash) {
    return fail(res, 409, 'TICKET_NOT_AVAILABLE', 'A QR entry ticket is available only for a paid, confirmed reservation that has not been completed.');
  }
  let ticket;
  try {
    ticket = createBookingTicket(booking, env.QR_SIGNING_SECRET, { allowExpired: booking.status === 'checked_in' });
  } catch (error) {
    return fail(res, 409, 'TICKET_EXPIRED', 'This booking ticket has expired. Contact the parking facility if you are still on site.');
  }
  if (!constantTimeStringEqual(ticket.tokenHash, String(booking.qr_token_hash))) {
    // Bookings confirmed before the ticket-signing fix stored a hash for a ticket signed with the
    // payment id instead of the booking id. Re-issue those (and only those) with the correct ticket.
    const [payments] = await pool.execute("SELECT id FROM payments WHERE booking_id = ? AND status IN ('paid','captured','succeeded')", [booking.id]);
    const legacyMatch = payments.some((payment) => {
      try {
        const legacy = createBookingTicket({ id: payment.id, end_at: booking.end_at }, env.QR_SIGNING_SECRET, { allowExpired: true });
        return constantTimeStringEqual(legacy.tokenHash, String(booking.qr_token_hash));
      } catch { return false; }
    });
    if (!legacyMatch) return fail(res, 409, 'TICKET_INVALIDATED', 'This ticket is no longer valid. Contact support for assistance.');
    await pool.execute('UPDATE bookings SET qr_token_hash = ? WHERE id = ? AND qr_token_hash = ?', [ticket.tokenHash, booking.id, booking.qr_token_hash]);
    await pool.execute(
      'INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata) VALUES (?, ?, ?, ?, ?)',
      [req.user.id, 'booking.ticket.reissued', 'booking', booking.id, JSON.stringify({ reason: 'legacy_payment_id_signature' })]
    );
  }
  const qrDataUrl = await QRCode.toDataURL(ticket.token, {
    errorCorrectionLevel: 'M', margin: 1, width: 320,
    color: { dark: '#10211d', light: '#ffffff' }
  });
  return res.json({
    ticket: {
      bookingId: booking.id,
      bookingCode: booking.booking_code,
      bookingStatus: booking.status,
      parkingLotName: booking.parking_lot_name,
      city: booking.city,
      slotCode: booking.slot_code,
      startAt: new Date(booking.start_at).toISOString(),
      endAt: new Date(booking.end_at).toISOString(),
      expiresAt: ticket.expiresAt,
      qrDataUrl
    }
  });
}));

// When is a space free? Upcoming booked windows (times only — never who booked) and the next start
// time that passes the same rules as booking itself: opening hours / weekly availability, no overlap
// with active reservations, and the near-term rule when the space is physically occupied.
const scheduleQuerySchema = z.object({ durationMinutes: z.coerce.number().int().min(30).max(30 * 24 * 60).default(120) });
const SCHEDULE_STEP_MS = 15 * 60_000;
const SCHEDULE_HORIZON_MS = 14 * 24 * 60 * 60_000;
const ceilToStep = (ms) => Math.ceil(ms / SCHEDULE_STEP_MS) * SCHEDULE_STEP_MS;

router.get('/slots/:slotId/schedule', requireAuth, asyncHandler(async (req, res) => {
  const slotId = idSchema.safeParse(req.params.slotId);
  if (!slotId.success) return fail(res, 400, 'INVALID_ID', 'The parking space identifier is invalid.');
  const query = scheduleQuerySchema.safeParse(req.query);
  if (!query.success) return validationFail(res, query);
  let slot;
  try { slot = await getSlotContext(pool, slotId.data, false); } catch (error) {
    if (error instanceof BookingError) return fail(res, error.status, error.code, error.message);
    throw error;
  }
  const [bookedRows] = await pool.execute(
    `SELECT start_at, end_at, status FROM bookings
      WHERE slot_id = ? AND end_at > UTC_TIMESTAMP() AND start_at < UTC_TIMESTAMP() + INTERVAL 14 DAY
        AND (status IN ('confirmed','checked_in') OR (status IN ('held','pending_payment') AND hold_expires_at > UTC_TIMESTAMP()))
      ORDER BY start_at LIMIT 100`,
    [slotId.data]
  );
  let scheduleRows = null;
  if (slot.listing_kind === 'shared_space') {
    [scheduleRows] = await pool.execute(
      'SELECT weekday, is_available, opens_at, closes_at FROM parking_availability_rules WHERE parking_lot_id = ? ORDER BY weekday',
      [slot.parking_lot_id]
    );
  }
  const timeZone = slot.timezone || 'UTC';
  const fitsSchedule = (start, end) => (scheduleRows
    ? isWithinWeeklyAvailability(start, end, scheduleRows, timeZone)
    : isWithinOperatingHours(start, end, slot.opening_time, slot.closing_time, timeZone));
  const windows = bookedRows.map((row) => ({ start: new Date(row.start_at).getTime(), end: new Date(row.end_at).getTime(), status: row.status }));
  const durationMs = query.data.durationMinutes * 60_000;
  const now = Date.now();
  let candidate = ceilToStep(now + 2 * 60_000);
  if (slot.physical_state !== 'empty') candidate = Math.max(candidate, ceilToStep(now + 30 * 60_000));
  let nextAvailable = null;
  for (let guard = 0; guard < 2000 && candidate < now + SCHEDULE_HORIZON_MS; guard += 1) {
    const end = candidate + durationMs;
    const clash = windows.find((window) => window.start < end && window.end > candidate);
    if (clash) { candidate = Math.max(candidate + SCHEDULE_STEP_MS, ceilToStep(clash.end)); continue; }
    if (fitsSchedule(new Date(candidate), new Date(end))) { nextAvailable = { startAt: new Date(candidate).toISOString(), endAt: new Date(end).toISOString() }; break; }
    candidate += SCHEDULE_STEP_MS;
  }
  return res.json({
    slot: { id: slot.slot_id, code: slot.slot_code, physicalState: slot.physical_state, operationalStatus: slot.operational_status },
    timezone: timeZone,
    openingTime: slot.opening_time, closingTime: slot.closing_time,
    occupiedNow: slot.physical_state === 'occupied',
    booked: windows.map((window) => ({ startAt: new Date(window.start).toISOString(), endAt: new Date(window.end).toISOString(), kind: window.status === 'checked_in' ? 'in_use' : window.status === 'confirmed' ? 'reserved' : 'held' })),
    durationMinutes: query.data.durationMinutes,
    nextAvailable
  });
}));

router.get('/:bookingId', requireAuth, asyncHandler(async (req, res) => {
  const parsedId = idSchema.safeParse(req.params.bookingId);
  if (!parsedId.success) return fail(res, 400, 'INVALID_ID', 'The booking identifier is invalid.');
  const isAdmin = req.user.roles.includes('admin');
  const row = await fetchBooking(pool, parsedId.data, req.user.id, isAdmin, false);
  if (!row) return fail(res, 404, 'BOOKING_NOT_FOUND', 'The booking was not found.');
  return res.json({ booking: mapBookingRow(row) });
}));

/**
 * A paid booking can be cancelled until its start time. Returns the payment being
 * reversed and the split between platform fee and wallet refund.
 */
async function paidCancellation(executor, booking, lock = false) {
  const suffix = lock ? ' FOR UPDATE' : '';
  const refuse = (code, message) => { throw new BookingError(409, code, message); };
  if (new Date(booking.start_at).getTime() <= Date.now()) refuse('CANCELLATION_WINDOW_CLOSED', 'A booking can only be cancelled before its start time.');
  const [payments] = await executor.execute(`SELECT id, provider, amount, currency, needs_reconciliation FROM payments WHERE booking_id = ? AND status = 'paid'${suffix}`, [booking.id]);
  // Extensions add wallet payments; more than one other payment means money was captured twice.
  if (!payments.length || payments.filter((item) => item.provider !== 'wallet').length > 1 || payments.some((item) => item.needs_reconciliation)) refuse('PAYMENT_REQUIRES_REVIEW', 'This payment needs manual review before it can be refunded. Contact support.');
  const [requests] = await executor.execute(`SELECT id FROM refund_requests WHERE booking_id = ? AND status IN ('requested','approved','processing','manual_review') LIMIT 1${suffix}`, [booking.id]);
  if (requests.length) refuse('REFUND_ALREADY_EXISTS', 'A refund request for this booking is already being reviewed.');
  const [sessions] = await executor.execute(`SELECT id FROM parking_sessions WHERE booking_id = ? LIMIT 1${suffix}`, [booking.id]);
  if (sessions.length) refuse('PARKING_SESSION_ACTIVE', 'This booking has already been used to enter the facility.');
  const [earnings] = await executor.execute(`SELECT id, status FROM host_earnings WHERE booking_id = ?${suffix}`, [booking.id]);
  if (earnings.length && !['pending', 'approved'].includes(earnings[0].status)) refuse('OWNER_SETTLEMENT_IN_PROGRESS', 'The host payout for this booking is already being settled. Contact support.');
  const paid = payments.reduce((sum, item) => sum + Number(item.amount), 0);
  return { payment: payments[0], payments, earning: earnings[0] ?? null, ...cancellationRefund(paid, env.PLATFORM_FEE_PERCENT) };
}

router.get('/:bookingId/cancellation-quote', requireAuth, asyncHandler(async (req, res) => {
  const parsedId = idSchema.safeParse(req.params.bookingId);
  if (!parsedId.success) return fail(res, 400, 'INVALID_ID', 'The booking identifier is invalid.');
  const row = await fetchBooking(pool, parsedId.data, req.user.id, req.user.roles.includes('admin'));
  if (!row) return fail(res, 404, 'BOOKING_NOT_FOUND', 'The booking was not found.');
  if (['held', 'pending_payment'].includes(row.status)) return res.json({ currency: row.currency, paidAmount: 0, platformFee: 0, refundAmount: 0, feePercent: 0 });
  if (row.status !== 'confirmed') return fail(res, 409, 'CANCELLATION_NOT_AVAILABLE', 'This booking can no longer be cancelled.');
  try {
    const { paidAmount, platformFee, refundAmount, feePercent } = await paidCancellation(pool, row);
    return res.json({ currency: row.currency, paidAmount, platformFee, refundAmount, feePercent });
  } catch (error) {
    if (error instanceof BookingError) return fail(res, error.status, error.code, error.message);
    throw error;
  }
}));

router.post('/:bookingId/cancel', requireAuth, asyncHandler(async (req, res, next) => {
  const parsedId = idSchema.safeParse(req.params.bookingId);
  if (!parsedId.success) return fail(res, 400, 'INVALID_ID', 'The booking identifier is invalid.');
  const connection = await pool.getConnection();
  try {
    const isAdmin = req.user.roles.includes('admin');
    const [slotRows] = await connection.execute('SELECT slot_id FROM bookings WHERE id = ?', [parsedId.data]);
    await connection.beginTransaction();
    // Same lock order as payment capture and gate entry: the space first, then the booking.
    if (slotRows.length) await connection.execute('SELECT id FROM parking_slots WHERE id = ? FOR UPDATE', [slotRows[0].slot_id]);
    const row = await fetchBooking(connection, parsedId.data, req.user.id, isAdmin, true);
    if (!row) throw new BookingError(404, 'BOOKING_NOT_FOUND', 'The booking was not found.');
    if (row.status === 'cancelled') {
      await connection.commit();
      return res.json({ booking: mapBookingRow(row), message: 'This booking was already cancelled.' });
    }
    if (!['held', 'pending_payment', 'confirmed'].includes(row.status)) {
      throw new BookingError(409, 'CANCELLATION_NOT_AVAILABLE', 'This booking can no longer be cancelled.');
    }
    let refund = null;
    if (row.status === 'confirmed') {
      refund = await paidCancellation(connection, row, true);
      for (const payment of refund.payments) await connection.execute("UPDATE payments SET status = 'refunded' WHERE id = ?", [payment.id]);
      await reverseHostShares(connection, row);
      if (refund.earning) await connection.execute("UPDATE host_earnings SET status = 'reversed' WHERE id = ?", [refund.earning.id]);
      if (refund.refundAmount > 0) {
        await applyWalletEntry(connection, {
          userId: row.user_id, currency: refund.payment.currency, type: 'booking_refund', amount: refund.refundAmount,
          bookingId: row.id, key: `booking-refund:${row.id}`,
          description: `Refund for booking ${row.booking_code} (platform fee ${refund.platformFee.toFixed(2)} withheld)`
        });
        await settleHostShares(connection, row.user_id);
      }
    } else {
      await connection.execute("UPDATE promo_redemptions SET status = 'released', expires_at = NULL WHERE booking_id = ? AND status = 'reserved'", [row.id]);
    }
    await connection.execute("UPDATE bookings SET status = 'cancelled', hold_expires_at = NULL, qr_token_hash = NULL WHERE id = ?", [row.id]);
    await connection.execute(
      'INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata) VALUES (?, ?, ?, ?, ?)',
      [req.user.id, 'booking.cancelled', 'booking', row.id, JSON.stringify({ previousStatus: row.status, platformFee: refund?.platformFee ?? 0, walletRefund: refund?.refundAmount ?? 0 })]
    );
    const message = refund
      ? `Booking cancelled. ${row.currency} ${refund.refundAmount.toFixed(2)} was added to your wallet; the platform fee of ${row.currency} ${refund.platformFee.toFixed(2)} was withheld.`
      : 'The unpaid reservation hold was cancelled.';
    await createNotification(connection, {
      userId: row.user_id, eventType: 'booking.cancelled', title: refund ? 'Booking cancelled and refunded' : 'Parking hold cancelled',
      message: `${row.booking_code}: ${message}`,
      ...(refund ? {} : { email: { templateKey: 'booking_cancelled', idempotencyKey: `booking-cancelled:${row.id}`, data: {
        bookingCode: row.booking_code, lotName: row.parking_lot_name, slotCode: row.slot_code
      } } })
    });
    const updated = await fetchBooking(connection, row.id, req.user.id, isAdmin, false);
    await connection.commit();
    return res.json({ booking: mapBookingRow(updated), message });
  } catch (error) {
    await connection.rollback().catch(() => {});
    if (error instanceof BookingError) return fail(res, error.status, error.code, error.message);
    return next(error);
  } finally {
    connection.release();
  }
}));

/** Takes back anything already credited to the owner's wallet for a cancelled booking. */
async function reverseHostShares(connection, booking) {
  const [credits] = await connection.execute(
    "SELECT user_id, currency, SUM(amount) AS total FROM wallet_transactions WHERE booking_id = ? AND entry_type = 'host_share' GROUP BY user_id, currency",
    [booking.id]
  );
  for (const credit of credits) {
    await applyWalletEntry(connection, {
      userId: credit.user_id, currency: credit.currency, type: 'host_share_reversal', amount: -Number(credit.total),
      bookingId: booking.id, key: `host-share-reversal:${booking.id}:${credit.user_id}`, description: `Cancelled booking ${booking.booking_code}`
    });
  }
  await connection.execute('DELETE FROM host_shares WHERE booking_id = ? AND paid_at IS NULL', [booking.id]);
}

const extendSchema = z.object({ minutes: z.coerce.number().int().min(15).max(24 * 60).multipleOf(15) });

/** Prices the added time and checks the space is still free for it. */
async function planExtension(executor, booking, minutes) {
  const refuse = (code, message) => { throw new BookingError(409, code, message); };
  if (!['confirmed', 'checked_in'].includes(booking.status)) refuse('EXTENSION_NOT_AVAILABLE', 'Only a paid booking that has not finished can be extended.');
  const oldEnd = new Date(booking.end_at);
  if (Date.now() > oldEnd.getTime() + env.OVERSTAY_GRACE_MINUTES * 60_000) refuse('EXTENSION_TOO_LATE', 'This booking has already run into overstay and cannot be extended.');
  const newEnd = new Date(oldEnd.getTime() + minutes * 60_000);
  const slot = await getSlotContext(executor, booking.slot_id);
  let open = isWithinOperatingHours(new Date(booking.start_at), newEnd, slot.opening_time, slot.closing_time, slot.timezone || 'UTC');
  if (slot.listing_kind === 'shared_space') {
    const [rows] = await executor.execute('SELECT weekday, is_available, opens_at, closes_at FROM parking_availability_rules WHERE parking_lot_id = ?', [slot.parking_lot_id]);
    open = isWithinWeeklyAvailability(new Date(booking.start_at), newEnd, rows, slot.timezone || 'UTC');
  }
  if (!open) refuse('OUTSIDE_OPERATING_HOURS', 'The extra time falls outside the facility’s opening hours.');
  const [conflicts] = await executor.execute(
    `SELECT id FROM bookings WHERE slot_id = ? AND id <> ? AND start_at < ? AND end_at > ?
        AND (status IN ('confirmed','checked_in') OR (status IN ('held','pending_payment') AND hold_expires_at > UTC_TIMESTAMP())) LIMIT 1`,
    [booking.slot_id, booking.id, toMysqlUtc(newEnd), toMysqlUtc(oldEnd)]
  );
  if (conflicts.length) refuse('BOOKING_CONFLICT', 'Someone else has this space right after you. Choose a shorter extension.');
  const quote = calculateBestQuote(await getPriceRows(executor, booking.slot_id, booking.parking_lot_id, booking.currency, oldEnd, newEnd), minutes);
  if (!quote) refuse('PRICING_NOT_CONFIGURED', 'This facility has no price for that extra time.');
  const base = roundMoney(quote.baseAmount);
  const tax = roundMoney(base * quote.taxRatePercent / 100);
  return { minutes, newEnd, baseAmount: base, taxAmount: tax, totalAmount: roundMoney(base + tax), currency: booking.currency };
}

router.post('/:bookingId/extension-quote', requireAuth, asyncHandler(async (req, res) => {
  const id = idSchema.safeParse(req.params.bookingId);
  const parsed = extendSchema.safeParse(req.body);
  if (!id.success || !parsed.success) return fail(res, 400, 'VALIDATION_ERROR', 'Choose extra time in 15-minute steps, up to 24 hours.');
  const booking = await fetchBooking(pool, id.data, req.user.id);
  if (!booking) return fail(res, 404, 'BOOKING_NOT_FOUND', 'The booking was not found.');
  try {
    const plan = await planExtension(pool, booking, parsed.data.minutes);
    return res.json({ currency: plan.currency, totalAmount: plan.totalAmount, newEndAt: plan.newEnd.toISOString() });
  } catch (error) {
    if (error instanceof BookingError) return fail(res, error.status, error.code, error.message);
    throw error;
  }
}));

// Extra time is paid from the wallet; top up first if the balance is short.
router.post('/:bookingId/extend', requireAuth, asyncHandler(async (req, res, next) => {
  const id = idSchema.safeParse(req.params.bookingId);
  const parsed = extendSchema.safeParse(req.body);
  if (!id.success || !parsed.success) return fail(res, 400, 'VALIDATION_ERROR', 'Choose extra time in 15-minute steps, up to 24 hours.');
  const connection = await pool.getConnection();
  try {
    const [slotRows] = await connection.execute('SELECT slot_id FROM bookings WHERE id = ? AND user_id = ?', [id.data, req.user.id]);
    await connection.beginTransaction();
    if (slotRows.length) await connection.execute('SELECT id FROM parking_slots WHERE id = ? FOR UPDATE', [slotRows[0].slot_id]);
    const booking = await fetchBooking(connection, id.data, req.user.id, false, true);
    if (!booking) throw new BookingError(404, 'BOOKING_NOT_FOUND', 'The booking was not found.');
    const plan = await planExtension(connection, booking, parsed.data.minutes);
    const endKey = plan.newEnd.getTime();
    if (plan.totalAmount > 0) {
      await applyWalletEntry(connection, {
        userId: req.user.id, currency: plan.currency, type: 'booking_extension', amount: -plan.totalAmount, requireFunds: true,
        bookingId: booking.id, key: `extension:${booking.id}:${endKey}`, description: `Extra ${plan.minutes} minutes on booking ${booking.booking_code}`
      });
    }
    const paymentId = randomUUID();
    await connection.execute(
      `INSERT INTO payments (id, booking_id, provider, provider_payment_id, amount, currency, status, idempotency_key, verified_at)
       VALUES (?, ?, 'wallet', ?, ?, ?, 'paid', ?, UTC_TIMESTAMP())`,
      [paymentId, booking.id, `wallet_${paymentId}`, plan.totalAmount, plan.currency, `extension:${booking.id}:${endKey}`]
    );
    const ticket = createBookingTicket({ id: booking.id, end_at: plan.newEnd }, env.QR_SIGNING_SECRET);
    await connection.execute(
      'UPDATE bookings SET end_at = ?, base_amount = base_amount + ?, tax_amount = tax_amount + ?, total_amount = total_amount + ?, qr_token_hash = ? WHERE id = ?',
      [toMysqlUtc(plan.newEnd), plan.baseAmount, plan.taxAmount, plan.totalAmount, ticket.tokenHash, booking.id]
    );
    const [earning] = await connection.execute(
      "UPDATE host_earnings SET gross_amount = gross_amount + ?, net_amount = net_amount + ? WHERE booking_id = ? AND status = 'pending'",
      [plan.baseAmount, plan.baseAmount, booking.id]
    );
    if (!earning.affectedRows) {
      const [[lot]] = await connection.execute('SELECT owner_user_id FROM parking_lots WHERE id = ?', [booking.parking_lot_id]);
      await queueHostShare(connection, { key: `extension:${booking.id}:${endKey}`, ownerUserId: lot?.owner_user_id, payerUserId: req.user.id, currency: plan.currency, amount: plan.baseAmount, bookingId: booking.id, description: `Extension on booking ${booking.booking_code}`, availableAt: new Date(booking.start_at) });
      await settleHostShares(connection, req.user.id);
    }
    await connection.execute("UPDATE overstay_incidents SET status = 'resolved', resolved_at = UTC_TIMESTAMP(3), resolution_note = 'Booking extended' WHERE booking_id = ? AND status = 'active'", [booking.id]);
    await connection.execute('INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata) VALUES (?, ?, ?, ?, ?)',
      [req.user.id, 'booking.extended', 'booking', booking.id, JSON.stringify({ minutes: plan.minutes, amount: plan.totalAmount })]);
    await createNotification(connection, { userId: req.user.id, eventType: 'booking.extended', title: 'Booking extended', message: `Booking ${booking.booking_code} now has ${plan.minutes} more minutes. Reopen your QR ticket; the old one no longer works.` });
    const updated = await fetchBooking(connection, booking.id, req.user.id);
    await connection.commit();
    return res.json({ booking: mapBookingRow(updated), message: 'Booking extended. Reopen your QR ticket; a saved copy of the old one no longer works.' });
  } catch (error) {
    await connection.rollback().catch(() => {});
    if (error instanceof InsufficientWalletBalance) return fail(res, 409, 'INSUFFICIENT_WALLET_BALANCE', 'Add money to your wallet to pay for the extra time.');
    if (error instanceof BookingError) return fail(res, error.status, error.code, error.message);
    return next(error);
  } finally { connection.release(); }
}));

export default router;
