import test from 'node:test';
import assert from 'node:assert/strict';
import { createRateLimiter } from '../src/middleware/rate-limit.js';

const call = async (limiter) => {
  let status = 200;
  const res = { setHeader() {}, status(code) { status = code; return this; }, json() {} };
  await limiter({ ip: '203.0.113.7', socket: {} }, res, () => {});
  return status;
};

test('requests over the limit are refused', async () => {
  const limiter = createRateLimiter({ max: 2, executor: null });
  assert.deepEqual([await call(limiter), await call(limiter), await call(limiter)], [200, 200, 429]);
});

test('the limit still applies when the shared store is down', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const limiter = createRateLimiter({ max: 1, executor: { execute: async () => { throw new Error('down'); } } });
  assert.deepEqual([await call(limiter), await call(limiter)], [200, 429]);
});
