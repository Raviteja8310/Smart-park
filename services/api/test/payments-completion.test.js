import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { maxSessionEnergy, passCovers, withdrawableAmount } from '../src/wallet/wallet-logic.js';
import { isPushEndpoint, vapidToken } from '../src/services/push.js';

test('referral credit cannot be withdrawn and debt leaves nothing to withdraw', () => {
  assert.equal(withdrawableAmount(500, 100), 400);
  assert.equal(withdrawableAmount(50, 100), 0);
  assert.equal(withdrawableAmount(-20, 0), 0);
});

test('a pass covers only stays of up to a day inside its dates in the facility time zone', () => {
  const pass = { startDate: '2027-01-01', endDate: '2027-02-01' };
  assert.equal(passCovers(pass, '2027-01-10T08:00:00Z', '2027-01-10T18:00:00Z', 'Asia/Kolkata'), true);
  assert.equal(passCovers(pass, '2027-01-31T17:00:00Z', '2027-01-31T20:00:00Z', 'Asia/Kolkata'), false);
  assert.equal(passCovers(pass, '2027-01-10T08:00:00Z', '2027-01-12T08:00:00Z'), false);
  assert.equal(passCovers(pass, '2026-12-31T08:00:00Z', '2026-12-31T10:00:00Z'), false);
});

test('billed charger energy is limited by power and session length', () => {
  assert.equal(maxSessionEnergy(7, '2027-01-01T00:00:00Z', '2027-01-01T02:00:00Z'), 15.9);
});

test('push subscriptions accept only real browser push services', () => {
  assert.equal(isPushEndpoint('https://fcm.googleapis.com/fcm/send/abc'), true);
  for (const bad of ['http://fcm.googleapis.com/x', 'https://fcm.googleapis.com.evil.example/x', 'https://127.0.0.1/x', 'https://fcm.googleapis.com:8443/x', 'nonsense']) assert.equal(isPushEndpoint(bad), false, bad);
});

test('the VAPID token is signed for the push service origin', () => {
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
  const point = ecdh.getPublicKey();
  const token = vapidToken('https://fcm.googleapis.com/fcm/send/abc', { publicKey: point.toString('base64url'), privateKey: ecdh.getPrivateKey('base64url'), subject: 'mailto:a@example.test' }, 1000);
  const [header, claims, signature] = token.split('.');
  assert.equal(JSON.parse(Buffer.from(claims, 'base64url')).aud, 'https://fcm.googleapis.com');
  const key = crypto.createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url') } });
  assert.equal(crypto.verify('sha256', Buffer.from(`${header}.${claims}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')), true);
});
