import { randomUUID } from 'node:crypto';
import { env } from '../config/env.js';
import { roundMoney } from './wallet-logic.js';

export class InsufficientWalletBalance extends Error {}

/**
 * Adds a signed amount to a user's wallet and records it. Must run inside the caller's
 * transaction. The idempotency key makes a repeated call a no-op.
 */
export async function applyWalletEntry(connection, { userId, currency, type, amount, bookingId = null, key, description, requireFunds = false }) {
  await connection.execute(
    'INSERT INTO wallet_accounts (user_id, currency, balance) VALUES (?, ?, 0) ON DUPLICATE KEY UPDATE user_id = user_id',
    [userId, currency]
  );
  const [[account]] = await connection.execute(
    'SELECT balance FROM wallet_accounts WHERE user_id = ? AND currency = ? FOR UPDATE', [userId, currency]
  );
  const [existing] = await connection.execute('SELECT balance_after FROM wallet_transactions WHERE idempotency_key = ?', [key]);
  if (existing.length) return { balance: Number(existing[0].balance_after), duplicate: true };
  const balance = roundMoney(Number(account.balance) + Number(amount));
  if (requireFunds && balance < 0) throw new InsufficientWalletBalance('Your wallet balance is not enough for this payment.');
  await connection.execute('UPDATE wallet_accounts SET balance = ? WHERE user_id = ? AND currency = ?', [balance, userId, currency]);
  await connection.execute(
    `INSERT INTO wallet_transactions (id, user_id, currency, entry_type, amount, balance_after, booking_id, idempotency_key, description)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [randomUUID(), userId, currency, type, roundMoney(amount), balance, bookingId, key, description]
  );
  return { balance, duplicate: false };
}

/** The first currency in which the user owes money, or null. */
export async function outstandingDebt(executor, userId) {
  const [rows] = await executor.execute('SELECT currency, balance FROM wallet_accounts WHERE user_id = ? AND balance < 0 LIMIT 1', [userId]);
  return rows.length ? { currency: rows[0].currency, amount: roundMoney(-Number(rows[0].balance)) } : null;
}

export const debtMessage = (debt) => `You owe ${debt.currency} ${debt.amount.toFixed(2)}. Add money to your wallet to clear it first.`;

/** Records money a facility owner earns from a charge to another user's wallet. */
export async function queueHostShare(connection, { key, ownerUserId, payerUserId, currency, amount, bookingId = null, description, availableAt = null }) {
  const share = roundMoney(Number(amount) * (1 - env.PLATFORM_FEE_PERCENT / 100));
  if (!ownerUserId || ownerUserId === payerUserId || share <= 0) return;
  await connection.execute(
    `INSERT IGNORE INTO host_shares (id, source_key, owner_user_id, payer_user_id, currency, amount, booking_id, description, available_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, UTC_TIMESTAMP(3)))`,
    [randomUUID(), key, ownerUserId, payerUserId, currency, share, bookingId, description, availableAt]
  );
}

/** Credits owners for every queued share whose payer no longer owes money. Needs a transaction. */
export async function settleHostShares(connection, payerUserId) {
  const [shares] = await connection.execute(
    `SELECT h.* FROM host_shares h
      WHERE h.paid_at IS NULL AND h.payer_user_id = ? AND h.available_at <= UTC_TIMESTAMP(3)
        AND NOT EXISTS (SELECT 1 FROM wallet_accounts w WHERE w.user_id = h.payer_user_id AND w.currency = h.currency AND w.balance < 0)
      FOR UPDATE`,
    [payerUserId]
  );
  for (const share of shares) {
    await applyWalletEntry(connection, {
      userId: share.owner_user_id, currency: share.currency, type: 'host_share', amount: Number(share.amount),
      bookingId: share.booking_id, key: `host-share:${share.source_key}`, description: share.description
    });
    await connection.execute('UPDATE host_shares SET paid_at = UTC_TIMESTAMP(3) WHERE id = ?', [share.id]);
  }
  return shares.length;
}
