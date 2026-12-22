import { createPublicKey, verify } from 'node:crypto';

/**
 * Verifies a Google Identity Services ID token (the `credential` from "Sign in with Google")
 * without extra dependencies: the RS256 signature is checked against Google's published keys,
 * then the issuer, audience (our OAuth client ID), expiry and verified-email claims.
 * Returns { sub, email, name, picture } or throws an Error with a `code`.
 */
export const GOOGLE_CERTS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const GOOGLE_ISSUERS = new Set(['accounts.google.com', 'https://accounts.google.com']);
const CLOCK_SKEW_SECONDS = 60;

let keyCache = { keys: new Map(), expiresAt: 0 };

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function decodeSegment(segment) {
  try {
    return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
  } catch {
    throw fail('GOOGLE_TOKEN_INVALID', 'The Google sign-in response could not be read.');
  }
}

async function googleKeys(fetchImpl, nowMs, forceRefresh = false) {
  if (!forceRefresh && keyCache.expiresAt > nowMs && keyCache.keys.size) return keyCache.keys;
  const response = await fetchImpl(GOOGLE_CERTS_URL, { signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw fail('GOOGLE_KEYS_UNAVAILABLE', 'Google sign-in is temporarily unavailable. Try again shortly.');
  const body = await response.json();
  const keys = new Map();
  for (const jwk of body.keys ?? []) {
    if (jwk.kty === 'RSA' && jwk.kid) keys.set(jwk.kid, createPublicKey({ key: jwk, format: 'jwk' }));
  }
  const maxAge = Number(/max-age=(\d+)/.exec(response.headers?.get?.('cache-control') ?? '')?.[1] ?? 3600);
  keyCache = { keys, expiresAt: nowMs + Math.min(Math.max(maxAge, 300), 86400) * 1000 };
  return keys;
}

export async function verifyGoogleIdToken(token, clientId, { fetchImpl = fetch, now = Date.now() } = {}) {
  if (!clientId) throw fail('GOOGLE_SIGNIN_NOT_CONFIGURED', 'Google sign-in is not configured.');
  const parts = String(token ?? '').split('.');
  if (parts.length !== 3 || parts.some((part) => !part)) throw fail('GOOGLE_TOKEN_INVALID', 'The Google sign-in response is invalid.');
  const [headerPart, payloadPart, signaturePart] = parts;
  const header = decodeSegment(headerPart);
  if (header.alg !== 'RS256' || !header.kid) throw fail('GOOGLE_TOKEN_INVALID', 'The Google sign-in response is invalid.');

  let keys = await googleKeys(fetchImpl, now);
  if (!keys.has(header.kid)) keys = await googleKeys(fetchImpl, now, true); // Google rotates keys.
  const key = keys.get(header.kid);
  if (!key) throw fail('GOOGLE_TOKEN_INVALID', 'The Google sign-in response is not signed by Google.');
  const signatureValid = verify('RSA-SHA256', Buffer.from(`${headerPart}.${payloadPart}`), key, Buffer.from(signaturePart, 'base64url'));
  if (!signatureValid) throw fail('GOOGLE_TOKEN_INVALID', 'The Google sign-in response is not signed by Google.');

  const claims = decodeSegment(payloadPart);
  const nowSeconds = Math.floor(now / 1000);
  if (!GOOGLE_ISSUERS.has(claims.iss)) throw fail('GOOGLE_TOKEN_INVALID', 'The Google sign-in response has an unexpected issuer.');
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audiences.includes(clientId)) throw fail('GOOGLE_TOKEN_INVALID', 'The Google sign-in response was issued for another app.');
  if (typeof claims.exp !== 'number' || claims.exp + CLOCK_SKEW_SECONDS < nowSeconds) throw fail('GOOGLE_TOKEN_EXPIRED', 'The Google sign-in has expired. Try again.');
  if (typeof claims.iat === 'number' && claims.iat - CLOCK_SKEW_SECONDS > nowSeconds) throw fail('GOOGLE_TOKEN_INVALID', 'The Google sign-in response is not valid yet.');
  if (!claims.sub || !claims.email) throw fail('GOOGLE_TOKEN_INVALID', 'Google did not share an email address for this account.');
  if (claims.email_verified !== true && claims.email_verified !== 'true') throw fail('GOOGLE_EMAIL_UNVERIFIED', 'This Google account’s email address is not verified.');
  return { sub: String(claims.sub), email: String(claims.email).toLowerCase(), name: typeof claims.name === 'string' ? claims.name : '', picture: typeof claims.picture === 'string' ? claims.picture : '' };
}

/** Test hook: clears cached Google keys. */
export function resetGoogleKeyCacheForTests() {
  keyCache = { keys: new Map(), expiresAt: 0 };
}
