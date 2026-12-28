import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { pool } from '../config/database.js';
import { canPurchaseParking, env } from '../config/env.js';
import { requireAuth } from '../middleware/authenticate.js';
import { createNotification } from '../services/notifications.js';
import { createBookingTicket } from '../tickets/ticket.js';
import { applyWalletEntry, InsufficientWalletBalance, outstandingDebt } from '../wallet/wallet.js';
import { requireRole } from '../middleware/authenticate.js';
import { toMinorUnits, verifyRazorpayCheckoutSignature } from '../payments/payment-logic.js';
import { razorpayRequest } from './payments.routes.js';
import { mockCapture, settleTopup } from '../wallet/topup.js';
import { withdrawableAmount } from '../wallet/wallet-logic.js';
import { platformEarnings } from '../wallet/platform-earnings.js';

const router = Router();
const asyncHandler = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
const paySchema = z.object({ bookingId: z.string().uuid() });
const fail = (res, status, code, message) => res.status(status).json({ error: { code, message } });

router.get('/', requireAuth, asyncHandler(async (req, res) => {
  const [accounts] = await pool.execute('SELECT currency, balance FROM wallet_accounts WHERE user_id = ?', [req.user.id]);
  const [transactions] = await pool.execute(
    `SELECT id, currency, entry_type, amount, balance_after, booking_id, description, created_at
       FROM wallet_transactions WHERE user_id = ? ORDER BY created_at DESC LIMIT 50`,
    [req.user.id]
  );
  const [promo] = await pool.execute(
    "SELECT currency, SUM(amount) AS total FROM wallet_transactions WHERE user_id = ? AND entry_type = 'referral_reward' GROUP BY currency", [req.user.id]
  );
  const [withdrawals] = await pool.execute(
    'SELECT id, currency, amount, destination, status, created_at FROM wallet_withdrawals WHERE user_id = ? ORDER BY created_at DESC LIMIT 20', [req.user.id]
  );
  return res.json({
    balances: accounts.map((row) => ({
      currency: row.currency, balance: Number(row.balance),
      withdrawable: withdrawableAmount(row.balance, promo.find((item) => item.currency === row.currency)?.total ?? 0)
    })),
    withdrawals: withdrawals.map((row) => ({ id: row.id, currency: row.currency, amount: Number(row.amount), destination: row.destination, status: row.status, createdAt: row.created_at })),
    transactions: transactions.map((row) => ({
      id: row.id, currency: row.currency, type: row.entry_type, amount: Number(row.amount),
      balanceAfter: Number(row.balance_after), bookingId: row.booking_id, description: row.description, createdAt: row.created_at
    }))
  });
}));

// Pays a held reservation in full from the wallet and confirms it.
router.post('/pay', requireAuth, asyncHandler(async (req, res) => {
  if (!canPurchaseParking(req.user)) return fail(res, 403, 'DRIVER_BOOKINGS_DISABLED', 'Online parking booking is temporarily unavailable.');
  const parsed = paySchema.safeParse(req.body);
  if (!parsed.success) return fail(res, 400, 'VALIDATION_ERROR', 'Choose a booking to pay.');
  const connection = await pool.getConnection();
  const refuse = async (status, code, message) => { await connection.rollback(); return fail(res, status, code, message); };
  try {
    const [initial] = await connection.execute('SELECT slot_id FROM bookings WHERE id = ? AND user_id = ?', [parsed.data.bookingId, req.user.id]);
    if (!initial.length) return fail(res, 404, 'BOOKING_NOT_FOUND', 'The booking was not found.');
    await connection.beginTransaction();
    const [[slot]] = await connection.execute('SELECT physical_state, operational_status FROM parking_slots WHERE id = ? FOR UPDATE', [initial[0].slot_id]);
    const [[booking]] = await connection.execute(
      `SELECT b.*, l.facility_status, l.owner_user_id, (b.hold_expires_at > UTC_TIMESTAMP()) AS hold_active
         FROM bookings b JOIN parking_lots l ON l.id = b.parking_lot_id WHERE b.id = ? AND b.user_id = ? FOR UPDATE`,
      [parsed.data.bookingId, req.user.id]
    );
    if (!['held', 'pending_payment'].includes(booking.status) || !booking.hold_active) {
      return refuse(409, 'HOLD_NOT_PAYABLE', 'This reservation hold is no longer awaiting payment.');
    }
    if (booking.facility_status !== 'active' || slot.operational_status !== 'open') return refuse(409, 'SLOT_UNAVAILABLE', 'This parking space is not currently open.');
    if (new Date(booking.start_at).getTime() - Date.now() < 30 * 60_000 && slot.physical_state !== 'empty') {
      return refuse(409, 'PHYSICAL_STATE_UNAVAILABLE', 'This space is not confirmed empty for a near-term booking.');
    }
    const amount = Number(booking.total_amount);
    if (!(amount > 0)) return refuse(409, 'NOTHING_TO_PAY', 'Use the normal checkout for this booking.');
    const entry = await applyWalletEntry(connection, {
      userId: req.user.id, currency: booking.currency, type: 'booking_payment', amount: -amount, requireFunds: true,
      bookingId: booking.id, key: `booking-payment:${booking.id}`, description: `Payment for booking ${booking.booking_code}`
    });
    const paymentId = randomUUID();
    await connection.execute(
      `INSERT INTO payments (id, booking_id, provider, provider_order_id, provider_payment_id, amount, currency, status, idempotency_key, verified_at)
       VALUES (?, ?, 'wallet', ?, ?, ?, ?, 'paid', ?, UTC_TIMESTAMP())`,
      [paymentId, booking.id, `wallet_${paymentId}`, `wallet_${paymentId}`, amount, booking.currency, `wallet:${booking.id}`]
    );
    const ticket = createBookingTicket({ id: booking.id, end_at: booking.end_at }, env.QR_SIGNING_SECRET);
    await connection.execute("UPDATE bookings SET status = 'confirmed', hold_expires_at = NULL, qr_token_hash = ? WHERE id = ?", [ticket.tokenHash, booking.id]);
    await connection.execute("UPDATE promo_redemptions SET status = 'redeemed', redeemed_at = UTC_TIMESTAMP(), expires_at = NULL WHERE booking_id = ? AND status = 'reserved'", [booking.id]);
    if (booking.owner_user_id) {
      await connection.execute(
        `INSERT IGNORE INTO host_earnings (id, booking_id, payment_id, owner_user_id, parking_lot_id, gross_amount, discount_amount,
           platform_fee_amount, net_amount, currency, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, GREATEST(0, ? - ?), ?, 'pending')`,
        [randomUUID(), booking.id, paymentId, booking.owner_user_id, booking.parking_lot_id, booking.base_amount, booking.discount_amount,
          booking.base_amount, booking.discount_amount, booking.currency]
      );
    }
    await connection.execute(
      'INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata) VALUES (?, ?, ?, ?, ?)',
      [req.user.id, 'payment.wallet', 'booking', booking.id, JSON.stringify({ paymentId, amount })]
    );
    await createNotification(connection, {
      userId: req.user.id, eventType: 'booking.confirmed', title: 'Booking paid from your wallet',
      message: `Booking ${booking.booking_code} is confirmed. Your QR entry ticket is ready.`
    });
    await connection.commit();
    return res.json({ success: true, message: 'Paid from your wallet. The booking is confirmed.', balance: entry.balance });
  } catch (error) {
    await connection.rollback().catch(() => {});
    if (error instanceof InsufficientWalletBalance) return fail(res, 409, 'INSUFFICIENT_WALLET_BALANCE', error.message);
    throw error;
  } finally { connection.release(); }
}));

router.get('/platform-earnings', requireAuth, requireRole('admin'), asyncHandler(async (_req, res) => res.json(await platformEarnings(pool))));

const amountSchema = z.coerce.number().finite().min(1).max(100000).multipleOf(0.01);
const topupSchema = z.object({ amount: amountSchema });
const withdrawalSchema = z.object({ amount: amountSchema, destination: z.string().trim().min(5).max(200) });

// Adding money is also how dues are paid: a negative balance is cleared first.
router.post('/topups', requireAuth, asyncHandler(async (req, res) => {
  const parsed = topupSchema.safeParse(req.body);
  if (!parsed.success) return fail(res, 400, 'VALIDATION_ERROR', 'Enter an amount between 1 and 100000.');
  if (env.PAYMENT_PROVIDER === 'mock' && env.NODE_ENV === 'production') return fail(res, 503, 'PAYMENTS_NOT_CONFIGURED', 'A production payment provider must be configured first.');
  const id = randomUUID();
  const currency = 'INR';
  const { amount } = parsed.data;
  let orderId = `mock_topup_order_${id}`;
  if (env.PAYMENT_PROVIDER === 'razorpay') {
    const order = await razorpayRequest('/orders', { method: 'POST', body: JSON.stringify({ amount: toMinorUnits(amount, currency), currency, receipt: `wallet-${id}`.slice(0, 40) }) });
    orderId = order.id;
  }
  await pool.execute('INSERT INTO wallet_topups (id, user_id, currency, amount, provider, provider_order_id) VALUES (?, ?, ?, ?, ?, ?)',
    [id, req.user.id, currency, amount, env.PAYMENT_PROVIDER, orderId]);
  return res.status(201).json({ topupId: id, provider: env.PAYMENT_PROVIDER, orderId, amount, currency, keyId: env.PAYMENT_PROVIDER === 'razorpay' ? env.RAZORPAY_KEY_ID : null });
}));

async function ownTopup(req, provider) {
  const id = z.string().uuid().safeParse(req.params.topupId);
  if (!id.success) return null;
  const [[topup]] = await pool.execute('SELECT * FROM wallet_topups WHERE id = ? AND user_id = ? AND provider = ?', [id.data, req.user.id, provider]);
  return topup ?? null;
}

router.post('/topups/:topupId/mock-complete', requireAuth, asyncHandler(async (req, res) => {
  if (env.NODE_ENV === 'production' || env.PAYMENT_PROVIDER !== 'mock') return fail(res, 404, 'NOT_FOUND', 'This development-only route is not available.');
  const topup = await ownTopup(req, 'mock');
  if (!topup) return fail(res, 404, 'TOPUP_NOT_FOUND', 'The test top-up was not found.');
  await settleTopup(mockCapture(topup));
  return res.json({ message: 'TEST MODE: money added to your wallet.' });
}));

router.post('/topups/:topupId/verify', requireAuth, asyncHandler(async (req, res) => {
  const topup = env.PAYMENT_PROVIDER === 'razorpay' ? await ownTopup(req, 'razorpay') : null;
  if (!topup) return fail(res, 404, 'TOPUP_NOT_FOUND', 'The top-up was not found.');
  const paymentId = String(req.body?.razorpay_payment_id ?? '');
  if (!verifyRazorpayCheckoutSignature({ orderId: topup.provider_order_id, paymentId, signature: String(req.body?.razorpay_signature ?? ''), secret: env.RAZORPAY_KEY_SECRET })) {
    return fail(res, 400, 'INVALID_PAYMENT_SIGNATURE', 'The payment confirmation could not be verified.');
  }
  const payment = await razorpayRequest(`/payments/${encodeURIComponent(paymentId)}`);
  if (payment.order_id !== topup.provider_order_id) return fail(res, 409, 'ORDER_MISMATCH', 'The payment does not match this top-up.');
  const result = await settleTopup({ topupId: topup.id, providerPaymentId: paymentId, capturedAmount: payment.amount, capturedCurrency: payment.currency, capturedStatus: payment.status });
  if (result.error) return fail(res, 409, result.error, 'The payment has not been captured for the expected amount yet.');
  return res.json({ message: 'Money added to your wallet.' });
}));

router.post('/withdrawals', requireAuth, asyncHandler(async (req, res) => {
  const parsed = withdrawalSchema.safeParse(req.body);
  if (!parsed.success) return fail(res, 400, 'VALIDATION_ERROR', 'Enter an amount and where to send it (UPI ID or bank reference).');
  const { amount, destination } = parsed.data;
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const id = randomUUID();
    const [[account]] = await connection.execute("SELECT balance FROM wallet_accounts WHERE user_id = ? AND currency = 'INR' FOR UPDATE", [req.user.id]);
    const [[promo]] = await connection.execute("SELECT COALESCE(SUM(amount), 0) AS total FROM wallet_transactions WHERE user_id = ? AND currency = 'INR' AND entry_type = 'referral_reward'", [req.user.id]);
    if (await outstandingDebt(connection, req.user.id) || amount > withdrawableAmount(account?.balance ?? 0, promo.total)) {
      await connection.rollback();
      return fail(res, 409, 'INSUFFICIENT_WALLET_BALANCE', 'That is more than you can withdraw. Referral credit cannot be withdrawn.');
    }
    await applyWalletEntry(connection, { userId: req.user.id, currency: 'INR', type: 'withdrawal', amount: -amount, requireFunds: true, key: `withdrawal:${id}`, description: 'Withdrawal requested' });
    await connection.execute("INSERT INTO wallet_withdrawals (id, user_id, currency, amount, destination) VALUES (?, ?, 'INR', ?, ?)", [id, req.user.id, amount, destination]);
    await connection.commit();
    return res.status(201).json({ message: 'Withdrawal requested. An administrator will send the money and mark it paid.' });
  } catch (error) {
    await connection.rollback().catch(() => {});
    throw error;
  } finally { connection.release(); }
}));

router.get('/withdrawals/queue', requireAuth, requireRole('admin'), asyncHandler(async (_req, res) => {
  const [rows] = await pool.execute(
    `SELECT w.id, w.currency, w.amount, w.destination, w.status, w.created_at, u.full_name, u.email
       FROM wallet_withdrawals w JOIN users u ON u.id = w.user_id WHERE w.status = 'requested' ORDER BY w.created_at LIMIT 200`
  );
  return res.json({ withdrawals: rows.map((row) => ({ id: row.id, currency: row.currency, amount: Number(row.amount), destination: row.destination, createdAt: row.created_at, userName: row.full_name, userEmail: row.email })) });
}));

// The administrator sends the money outside SmartPark, then records it (or rejects, which returns it).
router.patch('/withdrawals/:withdrawalId', requireAuth, requireRole('admin'), asyncHandler(async (req, res) => {
  const id = z.string().uuid().safeParse(req.params.withdrawalId);
  const parsed = z.object({ status: z.enum(['paid', 'rejected']), reference: z.string().trim().max(180).optional().default('') })
    .refine((value) => value.status !== 'paid' || value.reference.length >= 4).safeParse(req.body);
  if (!id.success || !parsed.success) return fail(res, 400, 'VALIDATION_ERROR', 'Give the transfer reference when marking a withdrawal paid.');
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [[row]] = await connection.execute('SELECT * FROM wallet_withdrawals WHERE id = ? FOR UPDATE', [id.data]);
    if (!row || row.status !== 'requested') { await connection.rollback(); return fail(res, 409, 'WITHDRAWAL_NOT_PENDING', 'This withdrawal is not awaiting review.'); }
    if (parsed.data.status === 'paid' && await outstandingDebt(connection, row.user_id)) {
      await connection.rollback();
      return fail(res, 409, 'USER_OWES_MONEY', 'This user now owes money. Reject the withdrawal so it is returned to their wallet.');
    }
    await connection.execute('UPDATE wallet_withdrawals SET status = ?, reference = ?, reviewed_by_user_id = ?, reviewed_at = UTC_TIMESTAMP(3) WHERE id = ?',
      [parsed.data.status, parsed.data.reference || null, req.user.id, row.id]);
    if (parsed.data.status === 'rejected') {
      await applyWalletEntry(connection, { userId: row.user_id, currency: row.currency, type: 'withdrawal_reversal', amount: Number(row.amount), key: `withdrawal-reversal:${row.id}`, description: 'Withdrawal rejected; money returned' });
    }
    await createNotification(connection, { userId: row.user_id, eventType: 'finance.withdrawal_reviewed', title: `Withdrawal ${parsed.data.status}`,
      message: `Your withdrawal of ${row.currency} ${Number(row.amount).toFixed(2)} was ${parsed.data.status === 'paid' ? 'sent' : 'rejected and returned to your wallet'}.` });
    await connection.execute('INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata) VALUES (?, ?, ?, ?, ?)',
      [req.user.id, `wallet.withdrawal_${parsed.data.status}`, 'wallet_withdrawal', row.id, JSON.stringify({ reference: parsed.data.reference || null })]);
    await connection.commit();
    return res.json({ message: 'Withdrawal updated.' });
  } catch (error) {
    await connection.rollback().catch(() => {});
    throw error;
  } finally { connection.release(); }
}));

export default router;
