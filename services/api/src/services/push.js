import crypto from 'node:crypto';
import { env } from '../config/env.js';

// Web Push without a payload: the browser is only woken to say "you have a new notification",
// so nothing personal passes through the push service and no encryption library is needed.
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/, /\.notify\.windows\.com$/, /^web\.push\.apple\.com$/];

/** Only real browser push services, so a subscription cannot make the server call arbitrary hosts. */
export function isPushEndpoint(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.port && PUSH_HOSTS.some((pattern) => pattern.test(url.hostname));
  } catch { return false; }
}

export const pushEnabled = () => Boolean(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY);

export function vapidToken(endpoint, { publicKey, privateKey, subject }, nowSeconds = Math.floor(Date.now() / 1000)) {
  const point = Buffer.from(publicKey, 'base64url');
  const key = crypto.createPrivateKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', d: privateKey, x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33, 65).toString('base64url') } });
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsigned = `${encode({ typ: 'JWT', alg: 'ES256' })}.${encode({ aud: new URL(endpoint).origin, exp: nowSeconds + 12 * 3600, sub: subject })}`;
  return `${unsigned}.${crypto.sign('sha256', Buffer.from(unsigned), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
}

export async function dispatchPushes(executor, send = fetch) {
  if (!pushEnabled()) return 0;
  const [subscriptions] = await executor.execute(
    `SELECT p.id, p.endpoint FROM push_subscriptions p
      WHERE EXISTS (SELECT 1 FROM notifications n WHERE n.user_id = p.user_id AND n.channel = 'in_app' AND n.created_at > p.last_pushed_at)
      LIMIT 200`);
  for (const item of subscriptions) {
    await executor.execute('UPDATE push_subscriptions SET last_pushed_at = UTC_TIMESTAMP(3) WHERE id = ?', [item.id]);
    if (!isPushEndpoint(item.endpoint)) continue;
    try {
      const token = vapidToken(item.endpoint, { publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY, subject: env.VAPID_SUBJECT });
      const response = await send(item.endpoint, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000), headers: { TTL: '86400', Authorization: `vapid t=${token}, k=${env.VAPID_PUBLIC_KEY}` } });
      if (response.status === 404 || response.status === 410) await executor.execute('DELETE FROM push_subscriptions WHERE id = ?', [item.id]);
    } catch { /* A push service that is down is retried with the next notification. */ }
  }
  return subscriptions.length;
}
