import crypto from 'node:crypto';

const ecdh = crypto.createECDH('prime256v1');
ecdh.generateKeys();
console.log('Add these to your .env file and keep the private key secret:');
console.log(`VAPID_PUBLIC_KEY=${ecdh.getPublicKey('base64url')}`);
console.log(`VAPID_PRIVATE_KEY=${ecdh.getPrivateKey('base64url')}`);
