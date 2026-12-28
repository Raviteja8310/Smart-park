import test from 'node:test';
import assert from 'node:assert/strict';
import { cancellationRefund, hourlyRateFromSnapshot, overstayCharge } from '../src/wallet/wallet-logic.js';

test('cancellation keeps the platform fee and refunds the rest', () => {
  assert.deepEqual(cancellationRefund(236, 10), { paidAmount: 236, feePercent: 10, platformFee: 23.6, refundAmount: 212.4 });
  assert.equal(cancellationRefund(99.99, 0).refundAmount, 99.99);
  assert.equal(cancellationRefund(50, 150).refundAmount, 0);
});

test('overstay is free within grace and billed per started hour after it', () => {
  const base = { endAt: '2026-01-01T10:00:00Z', graceMinutes: 10, hourlyRate: 40, multiplier: 1.5, taxPercent: 18 };
  assert.equal(overstayCharge({ ...base, departedAt: '2026-01-01T10:10:00Z' }).amount, 0);
  assert.deepEqual(overstayCharge({ ...base, departedAt: '2026-01-01T10:11:00Z' }), { minutesOverdue: 11, billedHours: 1, amount: 70.8 });
  assert.equal(overstayCharge({ ...base, departedAt: '2026-01-01T11:01:00Z' }).billedHours, 2);
});

test('hourly rate is derived from the booked quote', () => {
  assert.equal(hourlyRateFromSnapshot({ rateType: 'daily', unitAmount: 240, taxRatePercent: 5 }).hourlyRate, 10);
  assert.equal(hourlyRateFromSnapshot(null).hourlyRate, 0);
});
