import test from 'node:test';
import assert from 'node:assert/strict';
import { databaseSslOptions } from '../src/config/database-ssl.js';

test('database TLS is off unless DB_SSL is enabled', () => {
  assert.deepEqual(databaseSslOptions({ DB_SSL: false, DB_SSL_CA: 'ignored' }), {});
});

test('database TLS always verifies the server certificate', () => {
  const { ssl } = databaseSslOptions({ DB_SSL: true, DB_SSL_CA: '' });
  assert.equal(ssl.rejectUnauthorized, true);
  assert.equal('ca' in ssl, false);
});

test('a one-line CA certificate is expanded to PEM lines', () => {
  const { ssl } = databaseSslOptions({ DB_SSL: true, DB_SSL_CA: '-----BEGIN CERTIFICATE-----\\nabc\\n-----END CERTIFICATE-----' });
  assert.equal(ssl.ca, '-----BEGIN CERTIFICATE-----\nabc\n-----END CERTIFICATE-----');
});
