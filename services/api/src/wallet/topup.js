import { pool } from '../config/database.js';
import { toMinorUnits, validateCapturedPayment } from '../payments/payment-logic.js';
import { createNotification } from '../services/notifications.js';
import { applyWalletEntry, settleHostShares } from './wallet.js';

/** Credits a top-up once the provider has captured the exact amount. Safe to repeat. */
export async function settleTopup({ topupId, providerPaymentId, capturedAmount, capturedCurrency, capturedStatus }) {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [[topup]] = await connection.execute('SELECT * FROM wallet_topups WHERE id = ? FOR UPDATE', [topupId]);
    if (!topup) throw new Error('Top-up not found.');
    if (topup.status === 'paid') { await connection.commit(); return { alreadyProcessed: true }; }
    const check = validateCapturedPayment({
      expectedAmount: topup.amount, expectedCurrency: topup.currency, capturedAmount, capturedCurrency,
      providerOrderId: topup.provider_order_id, expectedProviderOrderId: topup.provider_order_id, capturedStatus
    });
    if (!check.ok) { await connection.rollback(); return { error: check.code }; }
    await connection.execute("UPDATE wallet_topups SET status = 'paid', provider_payment_id = ?, paid_at = UTC_TIMESTAMP(3) WHERE id = ?", [providerPaymentId, topup.id]);
    const entry = await applyWalletEntry(connection, {
      userId: topup.user_id, currency: topup.currency, type: 'topup', amount: Number(topup.amount),
      key: `topup:${topup.id}`, description: 'Money added to wallet'
    });
    await settleHostShares(connection, topup.user_id);
    await createNotification(connection, {
      userId: topup.user_id, eventType: 'payment.wallet_topup', title: 'Money added to your wallet',
      message: `${topup.currency} ${Number(topup.amount).toFixed(2)} was added to your wallet.`
    });
    await connection.commit();
    return { balance: entry.balance };
  } catch (error) {
    await connection.rollback().catch(() => {});
    throw error;
  } finally { connection.release(); }
}

export const mockCapture = (topup) => ({
  topupId: topup.id, providerPaymentId: `mock_topup_${topup.id}`,
  capturedAmount: toMinorUnits(topup.amount, topup.currency), capturedCurrency: topup.currency, capturedStatus: 'captured'
});
