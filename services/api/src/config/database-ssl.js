/**
 * TLS options for hosted MySQL. Local Docker MySQL keeps DB_SSL=false.
 * The server certificate and hostname are always verified: with DB_SSL_CA when the provider
 * issues its own CA certificate, otherwise with the public CAs built into Node.
 * DB_SSL_CA is the PEM text; literal "\n" sequences are accepted for one-line env values.
 */
export function databaseSslOptions({ DB_SSL, DB_SSL_CA }) {
  if (!DB_SSL) return {};
  const ca = String(DB_SSL_CA ?? '').replace(/\\n/g, '\n').trim();
  return { ssl: { minVersion: 'TLSv1.3', rejectUnauthorized: true, verifyIdentity: true, ...(ca ? { ca } : {}) } };
}
