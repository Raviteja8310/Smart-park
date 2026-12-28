/**
 * The platform's own income, derived from records that already exist, so it also covers the past.
 * Tax is collected for the government and is not counted.
 */
const EARNINGS_SQL = `
  SELECT 'cancellation_fee' AS source, a.created_at AS earned_at, b.currency,
         CAST(JSON_UNQUOTE(JSON_EXTRACT(a.metadata, '$.platformFee')) AS DECIMAL(12,2)) AS amount,
         CONCAT('Booking ', b.booking_code, ' cancelled') AS description
    FROM audit_logs a JOIN bookings b ON b.id = a.entity_id
   WHERE a.action = 'booking.cancelled'
  UNION ALL
  SELECT 'pass_cancellation_fee', t.created_at, t.currency, s.total_amount - t.amount, 'Monthly pass cancelled'
    FROM parking_subscriptions s JOIN wallet_transactions t ON t.idempotency_key = CONCAT('pass-refund:', s.id)
  UNION ALL
  SELECT 'service_fee', p.verified_at, b.currency, b.service_fee, CONCAT('Service fee on booking ', b.booking_code)
    FROM bookings b
    JOIN payments p ON p.id = (SELECT p2.id FROM payments p2 WHERE p2.booking_id = b.id AND p2.status = 'paid' ORDER BY p2.verified_at LIMIT 1)
   WHERE b.status IN ('confirmed','checked_in','completed','no_show')
  UNION ALL
  SELECT IF(t.entry_type = 'ev_charge', 'charging_commission', 'overstay_commission'), t.created_at, t.currency,
         -t.amount - COALESCE(h.amount, 0), t.description
    FROM wallet_transactions t LEFT JOIN host_shares h ON h.source_key = t.idempotency_key
   WHERE t.entry_type IN ('overstay_charge','ev_charge')`;

export async function platformEarnings(executor) {
  const [totals] = await executor.execute(
    `SELECT source, currency, COUNT(*) AS entries, SUM(amount) AS total,
            SUM(IF(earned_at >= DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-01'), amount, 0)) AS this_month
       FROM (${EARNINGS_SQL}) e WHERE amount > 0 GROUP BY source, currency`
  );
  const [recent] = await executor.execute(`SELECT * FROM (${EARNINGS_SQL}) e WHERE amount > 0 ORDER BY earned_at DESC LIMIT 20`);
  return {
    totals: totals.map((row) => ({ source: row.source, currency: row.currency, entries: Number(row.entries), total: Number(row.total), thisMonth: Number(row.this_month) })),
    recent: recent.map((row) => ({ source: row.source, currency: row.currency, amount: Number(row.amount), description: row.description, earnedAt: row.earned_at }))
  };
}
