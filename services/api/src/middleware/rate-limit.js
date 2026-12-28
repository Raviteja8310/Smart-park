import { createHash } from 'node:crypto';
import { pool } from '../config/database.js';
import { env } from '../config/env.js';

/**
 * Request limiter. Counts live in the database when RATE_LIMIT_STORE is "database" (the production
 * default), so several API servers and serverless instances share one limit. If the database cannot
 * be reached or the table is missing, each server falls back to counting in its own memory.
 */
export function createRateLimiter({ windowMs = 15 * 60 * 1000, max = 10, keyPrefix = 'default', executor = env.RATE_LIMIT_STORE === 'database' ? pool : null } = {}) {
  const buckets = new Map();
  let warned = false;
  const cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, value] of buckets) {
      if (value.resetAt <= now) buckets.delete(key);
    }
    executor?.execute('DELETE FROM rate_limit_buckets WHERE reset_at <= UTC_TIMESTAMP(3) LIMIT 1000').catch(() => {});
  }, Math.min(windowMs, 60_000));
  cleanupTimer.unref?.();

  function countInMemory(key) {
    const now = Date.now();
    let bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + windowMs };
      buckets.set(key, bucket);
    }
    bucket.count += 1;
    return bucket;
  }

  async function countShared(key) {
    const hashed = createHash('sha256').update(key).digest('hex'); // no addresses stored
    await executor.execute(
      `INSERT INTO rate_limit_buckets (bucket_key, hits, reset_at)
       VALUES (?, 1, UTC_TIMESTAMP(3) + INTERVAL ? MICROSECOND) AS incoming
       ON DUPLICATE KEY UPDATE
         hits = IF(rate_limit_buckets.reset_at <= UTC_TIMESTAMP(3), 1, rate_limit_buckets.hits + 1),
         reset_at = IF(rate_limit_buckets.reset_at <= UTC_TIMESTAMP(3), incoming.reset_at, rate_limit_buckets.reset_at)`,
      [hashed, windowMs * 1000]
    );
    const [[row]] = await executor.execute('SELECT hits, reset_at FROM rate_limit_buckets WHERE bucket_key = ?', [hashed]);
    return { count: Number(row.hits), resetAt: new Date(row.reset_at).getTime() };
  }

  return async function rateLimiter(req, res, next) {
    const key = `${keyPrefix}:${req.ip || req.socket.remoteAddress || 'unknown'}`;
    let bucket;
    try {
      bucket = executor ? await countShared(key) : countInMemory(key);
    } catch (error) {
      if (!warned) console.warn(`Shared rate limit unavailable, counting per server: ${error.code ?? error.message}`);
      warned = true;
      bucket = countInMemory(key);
    }
    res.setHeader('RateLimit-Limit', String(max));
    res.setHeader('RateLimit-Remaining', String(Math.max(0, max - bucket.count)));
    res.setHeader('RateLimit-Reset', String(Math.ceil(bucket.resetAt / 1000)));
    if (bucket.count > max) {
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil((bucket.resetAt - Date.now()) / 1000))));
      return res.status(429).json({
        error: { code: 'RATE_LIMITED', message: 'Too many attempts. Please wait and try again.' }
      });
    }
    return next();
  };
}
