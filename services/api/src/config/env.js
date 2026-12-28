import dotenv from 'dotenv';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { productionConfigIssues } from './production-rules.js';

const currentDir = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(currentDir, '../../../../');
dotenv.config({ path: resolve(projectRoot, '.env') });

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  SMARTPARK_PROCESS: z.enum(['api', 'email-worker', 'sms-worker', 'operations-worker']).default('api'),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  WEB_ORIGIN: z.string().url().default('http://127.0.0.1:3000'),
  // Address put in emailed links (verification, referral). Set it to an address other devices can open,
  // e.g. http://<this PC's Wi-Fi IP>:3000 on a home network or the public site URL. Defaults to WEB_ORIGIN.
  APP_PUBLIC_URL: z.string().url().optional().or(z.literal('')),
  // Reverse proxies in front of the API whose X-Forwarded-For entries are trusted (0 = none).
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(10).default(0),
  SESSION_TTL_HOURS: z.coerce.number().int().min(1).max(720).default(168),
  DB_HOST: z.string().min(1).default('127.0.0.1'),
  DB_PORT: z.coerce.number().int().min(1).max(65535).default(3306),
  DB_NAME: z.string().min(1).default('smartpark'),
  DB_USER: z.string().min(1).default('smartpark_app'),
  DB_PASSWORD: z.string().default('change_this_local_password'),
  // Hosted MySQL: encrypt the connection; DB_SSL_CA is the provider's CA certificate (PEM), if it has its own.
  DB_SSL: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  DB_SSL_CA: z.string().default(''),
  SMTP_HOST: z.string().default(''),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
  SMTP_SECURE: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  SMTP_USER: z.string().default(''),
  SMTP_PASSWORD: z.string().default(''),
  MAIL_FROM: z.string().default('SmartPark <no-reply@smartpark.local>'),
  SMS_PROVIDER: z.enum(['none', 'twilio']).default('none'),
  TWILIO_ACCOUNT_SID: z.string().default(''),
  TWILIO_AUTH_TOKEN: z.string().default(''),
  TWILIO_FROM_NUMBER: z.string().default(''),
  GATE_DEVICE_SERVICE_TOKEN: z.string().default(''),
  PAYMENT_PROVIDER: z.enum(['mock', 'razorpay']).default('mock'),
  RAZORPAY_KEY_ID: z.string().default(''),
  RAZORPAY_KEY_SECRET: z.string().default(''),
  RAZORPAY_WEBHOOK_SECRET: z.string().default(''),
  // Share of a cancelled paid booking that the platform keeps; the rest goes to the driver's wallet.
  PLATFORM_FEE_PERCENT: z.coerce.number().min(0).max(100).default(10),
  // Overstay: free minutes after the booked end, then the booked hourly rate times this multiplier.
  OVERSTAY_GRACE_MINUTES: z.coerce.number().int().min(1).max(120).default(10),
  OVERSTAY_RATE_MULTIPLIER: z.coerce.number().min(0).max(10).default(1.5),
  // A paid booking with no entry is closed as a no-show this long after its end.
  NO_SHOW_AFTER_MINUTES: z.coerce.number().int().min(15).max(24 * 60).default(60),
  // Let number-plate recognition check vehicles in and out. Off by default: a copied plate would pass.
  ANPR_AUTO_GATE: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  ANPR_AUTO_MIN_CONFIDENCE: z.coerce.number().min(0.5).max(1).default(0.9),
  // Web push keys from `npm run vapid:keys --workspace @smartpark/api`; empty disables push.
  // Unset means "database" in production and "memory" elsewhere.
  RATE_LIMIT_STORE: z.enum(['', 'memory', 'database']).default('').transform((value) => value || (process.env.NODE_ENV === 'production' ? 'database' : 'memory')),
  VAPID_PUBLIC_KEY: z.string().default(''),
  VAPID_PRIVATE_KEY: z.string().default(''),
  VAPID_SUBJECT: z.string().default('mailto:admin@smartpark.local'),
  QR_SIGNING_SECRET: z.string().min(32).default('local-development-only-smartpark-qr-secret-change-before-deployment'),
  VISION_API_TOKEN: z.string().default(''),
  // Shared secret Vercel Cron sends as `Authorization: Bearer <CRON_SECRET>`; empty disables /api/internal.
  CRON_SECRET: z.string().default(''),
  // Optional "Sign in with Google": the OAuth 2.0 Web client ID from Google Cloud Console (public value).
  GOOGLE_CLIENT_ID: z.string().trim().default(''),
  ALLOW_DRIVER_BOOKINGS: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
}).superRefine((value, ctx) => {
  for (const issue of productionConfigIssues(value)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: [issue.path], message: issue.message });
  }
  if (value.SMS_PROVIDER === 'twilio') {
    if (!value.TWILIO_ACCOUNT_SID) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['TWILIO_ACCOUNT_SID'], message: 'TWILIO_ACCOUNT_SID is required when SMS_PROVIDER=twilio.' });
    if (!value.TWILIO_AUTH_TOKEN) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['TWILIO_AUTH_TOKEN'], message: 'TWILIO_AUTH_TOKEN is required when SMS_PROVIDER=twilio.' });
    if (!/^\+[1-9][0-9]{7,14}$/.test(value.TWILIO_FROM_NUMBER)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['TWILIO_FROM_NUMBER'], message: 'TWILIO_FROM_NUMBER must be an E.164 phone number.' });
  }
  if (value.SMARTPARK_PROCESS !== 'email-worker' && value.SMARTPARK_PROCESS !== 'sms-worker' && value.SMARTPARK_PROCESS !== 'operations-worker' && value.PAYMENT_PROVIDER === 'razorpay') {
    if (!value.RAZORPAY_KEY_ID) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['RAZORPAY_KEY_ID'], message: 'RAZORPAY_KEY_ID is required when Razorpay is enabled.' });
    if (!value.RAZORPAY_KEY_SECRET) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['RAZORPAY_KEY_SECRET'], message: 'RAZORPAY_KEY_SECRET is required when Razorpay is enabled.' });
  }
});

const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
  console.error('Invalid environment configuration:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = parsed.data;
env.APP_PUBLIC_URL = (env.APP_PUBLIC_URL || env.WEB_ORIGIN).replace(/\/$/, '');
/** Browser origins allowed to call the API: WEB_ORIGIN plus the origin of APP_PUBLIC_URL. */
const configuredOrigins = [new URL(env.WEB_ORIGIN).origin, new URL(env.APP_PUBLIC_URL).origin];
// Development only: http://localhost and http://127.0.0.1 are the same machine. Google sign-in accepts only
// "localhost" as a test address, so allow the localhost/127.0.0.1 twin of each configured local origin.
const localTwin = (origin) => (origin.includes('//127.0.0.1:') ? origin.replace('//127.0.0.1:', '//localhost:')
  : origin.includes('//localhost:') ? origin.replace('//localhost:', '//127.0.0.1:') : origin);
const localTwins = env.NODE_ENV === 'development' ? configuredOrigins.map(localTwin) : [];
export const allowedOrigins = [...new Set([...configuredOrigins, ...localTwins])];

// Local development: a Gmail SMTP block whose address or App Password has not been filled in yet
// counts as "email not configured", so links and codes keep going to the API terminal until it is.
if (env.NODE_ENV === 'development' && /(^|\.)(gmail|googlemail)\.com$/i.test(env.SMTP_HOST) && (!env.SMTP_USER.trim() || !env.SMTP_PASSWORD.trim())) {
  console.warn('Gmail SMTP is set up but SMTP_USER or SMTP_PASSWORD is empty; emails will be printed in this terminal instead of sent.');
  env.SMTP_HOST = '';
}

export function canPurchaseParking(user) {
  return env.ALLOW_DRIVER_BOOKINGS || user?.roles?.some((role) => ['host', 'admin'].includes(role));
}
