import { randomUUID } from 'node:crypto';
import { env } from '../config/env.js';
import { createNotification } from '../services/notifications.js';
import { applyWalletEntry, queueHostShare, settleHostShares } from '../wallet/wallet.js';
import { hourlyRateFromSnapshot, overstayCharge } from '../wallet/wallet-logic.js';

// How long a camera must keep reporting the space empty before the departure is accepted.
const DEPARTURE_CONFIRM_MS = 3 * 60_000;

export function estimateCharge(booking, departedAt) {
  return overstayCharge({
    endAt: booking.end_at, departedAt,
    graceMinutes: env.OVERSTAY_GRACE_MINUTES,
    multiplier: env.OVERSTAY_RATE_MULTIPLIER,
    ...hourlyRateFromSnapshot(booking.pricing_snapshot)
  });
}

/**
 * Charges the driver's wallet for an overstay that has ended. Runs inside the caller's
 * transaction with the booking row locked. Safe to call more than once per booking.
 */
export async function chargeOverstay(connection, booking, departedAt, detectedBy) {
  const charge = estimateCharge(booking, departedAt);
  if (charge.amount <= 0) return charge;
  const entry = await applyWalletEntry(connection, {
    userId: booking.user_id, currency: booking.currency, type: 'overstay_charge', amount: -charge.amount,
    bookingId: booking.id, key: `overstay:${booking.id}`,
    description: `Overstay of ${charge.minutesOverdue} minutes on booking ${booking.booking_code} (${charge.billedHours} h billed)`
  });
  if (entry.duplicate) return charge;
  const [[lot]] = await connection.execute('SELECT owner_user_id FROM parking_lots WHERE id = ?', [booking.parking_lot_id]);
  await queueHostShare(connection, {
    key: `overstay:${booking.id}`, ownerUserId: lot?.owner_user_id, payerUserId: booking.user_id, currency: booking.currency,
    amount: charge.amount, bookingId: booking.id, description: `Overstay fee share for booking ${booking.booking_code}`
  });
  await settleHostShares(connection, booking.user_id);
  await connection.execute(
    `INSERT INTO overstay_incidents (id, session_id, booking_id, parking_lot_id, slot_id, status, detected_by, grace_minutes, minutes_overdue, charge_amount, charged_at, resolved_at, resolution_note)
     VALUES (?, NULL, ?, ?, ?, 'resolved', ?, ?, ?, ?, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3), 'Vehicle left; overstay charged')
     ON DUPLICATE KEY UPDATE status='resolved', minutes_overdue=VALUES(minutes_overdue), charge_amount=VALUES(charge_amount),
       charged_at=VALUES(charged_at), resolved_at=VALUES(resolved_at), resolution_note=VALUES(resolution_note)`,
    [randomUUID(), booking.id, booking.parking_lot_id, booking.slot_id, detectedBy, env.OVERSTAY_GRACE_MINUTES, charge.minutesOverdue, charge.amount]
  );
  await createNotification(connection, {
    userId: booking.user_id, eventType: 'billing.overstay_charged', title: 'Overstay fee charged to your wallet',
    message: `${booking.currency} ${charge.amount.toFixed(2)} was charged for staying ${charge.minutesOverdue} minutes past booking ${booking.booking_code}.`
      + (entry.balance < 0 ? ` You owe ${booking.currency} ${Math.abs(entry.balance).toFixed(2)}.` : '')
  });
  return charge;
}

/**
 * Decides from camera history whether the car of an overdue booking has left.
 * The camera must have seen a car between arrival and departure, so a camera that
 * never detected the vehicle cannot end the session.
 */
export async function cameraDeparture(executor, booking, now = new Date()) {
  const [[row]] = await executor.execute(
    `SELECT MIN(e.observed_at) AS left_at FROM occupancy_events e
      WHERE e.slot_id = ? AND e.observed_state = 'empty' AND e.observed_at > ?
        AND NOT EXISTS (SELECT 1 FROM occupancy_events later
                         WHERE later.slot_id = e.slot_id AND later.observed_state = 'occupied' AND later.observed_at > e.observed_at)
        AND EXISTS (SELECT 1 FROM occupancy_events seen
                     WHERE seen.slot_id = e.slot_id AND seen.observed_state = 'occupied'
                       AND seen.observed_at >= DATE_SUB(?, INTERVAL 15 MINUTE) AND seen.observed_at < e.observed_at)`,
    [booking.slot_id, booking.end_at, booking.start_at]
  );
  if (!row?.left_at || booking.physical_state !== 'empty') return null;
  const leftAt = new Date(row.left_at);
  return now.getTime() - leftAt.getTime() >= DEPARTURE_CONFIRM_MS ? leftAt : null;
}

/**
 * For a paid booking that never scanned in: true when the camera shows that a car which
 * arrived during this booking is still in the space after the booked end.
 */
export async function cameraSeesSameCar(executor, booking) {
  if (booking.physical_state !== 'occupied') return false;
  const [[row]] = await executor.execute(
    `SELECT MIN(e.observed_at) AS since FROM occupancy_events e
      WHERE e.slot_id = ? AND e.observed_state = 'occupied'
        AND e.observed_at > COALESCE((SELECT MAX(x.observed_at) FROM occupancy_events x
                                       WHERE x.slot_id = ? AND x.observed_state = 'empty'), '1970-01-01')`,
    [booking.slot_id, booking.slot_id]
  );
  if (!row?.since) return false;
  const since = new Date(row.since).getTime();
  return since >= new Date(booking.start_at).getTime() - 15 * 60_000 && since < new Date(booking.end_at).getTime();
}
