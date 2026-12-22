import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { verifyGoogleIdToken, resetGoogleKeyCacheForTests } from '../src/security/google-id-token.js';

const CLIENT_ID = 'test-client.apps.googleusercontent.com';
const NOW = Date.UTC(2026, 11, 11, 12, 0, 0);
const google = generateKeyPairSync('rsa', { modulusLength: 2048 });
const attacker = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...google.publicKey.export({ format: 'jwk' }), kid: 'google-key-1', alg: 'RS256', use: 'sig' };

function makeToken(claims = {}, { key = google.privateKey, kid = 'google-key-1', alg = 'RS256' } = {}) {
  const header = Buffer.from(JSON.stringify({ alg, kid, typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    iss: 'https://accounts.google.com', aud: CLIENT_ID, sub: '1234567890', email: 'Driver@Example.com',
    email_verified: true, name: 'Test Driver', iat: NOW / 1000 - 10, exp: NOW / 1000 + 3600, ...claims
  })).toString('base64url');
  const signature = sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), key).toString('base64url');
  return `${header}.${payload}.${signature}`;
}
function fakeFetch(calls = { n: 0 }) {
  return async () => { calls.n += 1; return { ok: true, json: async () => ({ keys: [jwk] }), headers: { get: () => 'public, max-age=3600' } }; };
}
const run = (token, opts = {}) => { resetGoogleKeyCacheForTests(); return verifyGoogleIdToken(token, CLIENT_ID, { fetchImpl: fakeFetch(), now: NOW, ...opts }); };

test('a valid Google ID token returns the verified identity with a lower-cased email', async () => {
  const identity = await run(makeToken());
  assert.deepEqual(identity, { sub: '1234567890', email: 'driver@example.com', name: 'Test Driver', picture: '' });
});

test('Google ID tokens are rejected for another app, after expiry, or with an unverified email', async () => {
  await assert.rejects(run(makeToken({ aud: 'someone-else.apps.googleusercontent.com' })), { code: 'GOOGLE_TOKEN_INVALID' });
  await assert.rejects(run(makeToken({ exp: NOW / 1000 - 3600 })), { code: 'GOOGLE_TOKEN_EXPIRED' });
  await assert.rejects(run(makeToken({ email_verified: false })), { code: 'GOOGLE_EMAIL_UNVERIFIED' });
  await assert.rejects(run(makeToken({ iss: 'https://evil.example' })), { code: 'GOOGLE_TOKEN_INVALID' });
});

test('Google ID tokens signed with another key, an unknown key or another algorithm are rejected', async () => {
  await assert.rejects(run(makeToken({}, { key: attacker.privateKey })), { code: 'GOOGLE_TOKEN_INVALID' });
  await assert.rejects(run(makeToken({}, { kid: 'unknown-key' })), { code: 'GOOGLE_TOKEN_INVALID' });
  await assert.rejects(run(makeToken({}, { alg: 'HS256' })), { code: 'GOOGLE_TOKEN_INVALID' });
  await assert.rejects(run('not-a-token'), { code: 'GOOGLE_TOKEN_INVALID' });
});

test('Google sign-in fails closed when no client ID is configured', async () => {
  await assert.rejects(verifyGoogleIdToken(makeToken(), '', { fetchImpl: fakeFetch(), now: NOW }), { code: 'GOOGLE_SIGNIN_NOT_CONFIGURED' });
});

test('Google signing keys are cached and refreshed when an unknown key id appears', async () => {
  resetGoogleKeyCacheForTests();
  const calls = { n: 0 };
  const fetchImpl = fakeFetch(calls);
  await verifyGoogleIdToken(makeToken(), CLIENT_ID, { fetchImpl, now: NOW });
  await verifyGoogleIdToken(makeToken(), CLIENT_ID, { fetchImpl, now: NOW });
  assert.equal(calls.n, 1, 'keys are fetched once and cached');
  await assert.rejects(verifyGoogleIdToken(makeToken({}, { kid: 'rotated' }), CLIENT_ID, { fetchImpl, now: NOW }));
  assert.equal(calls.n, 2, 'an unknown key id triggers one refresh');
});
