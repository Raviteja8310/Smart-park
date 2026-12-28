export const roundMoney = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

/** Splits a paid amount into the platform fee the platform keeps and the wallet refund. */
export function cancellationRefund(paidAmount, feePercent) {
  const paid = roundMoney(paidAmount);
  const percent = Math.min(100, Math.max(0, Number(feePercent) || 0));
  const platformFee = roundMoney(paid * percent / 100);
  return { paidAmount: paid, feePercent: percent, platformFee, refundAmount: roundMoney(paid - platformFee) };
}

const MINUTES_PER_RATE = { hourly: 60, daily: 24 * 60, monthly: 30 * 24 * 60 };

/** Hourly price the driver agreed to when booking, derived from the stored quote. */
export function hourlyRateFromSnapshot(snapshot) {
  const quote = typeof snapshot === 'string' ? JSON.parse(snapshot) : snapshot;
  const minutes = MINUTES_PER_RATE[quote?.rateType];
  const amount = Number(quote?.unitAmount);
  if (!minutes || !Number.isFinite(amount) || amount < 0) return { hourlyRate: 0, taxPercent: 0 };
  return { hourlyRate: amount * 60 / minutes, taxPercent: Number(quote.taxRatePercent) || 0 };
}

/**
 * No charge inside the grace period. Past it, every started hour since the booked
 * end time is charged at the booked hourly rate times the multiplier, plus tax.
 */
export function overstayCharge({ endAt, departedAt, graceMinutes, hourlyRate, multiplier, taxPercent = 0 }) {
  const minutes = Math.max(0, Math.floor((new Date(departedAt).getTime() - new Date(endAt).getTime()) / 60_000));
  if (minutes <= graceMinutes) return { minutesOverdue: minutes, billedHours: 0, amount: 0 };
  const billedHours = Math.ceil(minutes / 60);
  const amount = roundMoney(billedHours * hourlyRate * multiplier * (1 + taxPercent / 100));
  return { minutesOverdue: minutes, billedHours, amount };
}

/** Referral credit can be spent but never withdrawn as cash. */
export function withdrawableAmount(balance, promotionalCredit) {
  return Math.max(0, roundMoney(Number(balance) - Number(promotionalCredit)));
}

/** A charger cannot deliver more than its power times the session length (10% tolerance). */
export function maxSessionEnergy(powerKw, startedAt, endedAt) {
  const hours = Math.max(0, new Date(endedAt).getTime() - new Date(startedAt).getTime()) / 3_600_000;
  return roundMoney(Number(powerKw) * hours * 1.1 + 0.5);
}

/** True when a whole stay falls inside a pass that runs from startDate up to (not including) endDate, in the facility's time zone. */
export function passCovers(pass, startAt, endAt, timeZone = 'UTC') {
  const day = (value) => new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(value));
  const duration = new Date(endAt).getTime() - new Date(startAt).getTime();
  return duration <= 24 * 3_600_000 && day(startAt) >= pass.startDate && day(endAt) < pass.endDate;
}
