import { env } from '../config/env.js';
import { getSmtpTransport, mailFrom } from './smtp.js';

/** Six-digit account verification code (replaces the old verification link). Works on any device:
 *  the person reads the code in their email and types it into SmartPark. */
export async function sendVerificationCodeEmail(email, code) {
  const expiryMinutes = 10;
  const logCode = () => console.info(`\n[SmartPark development email]\nTo: ${email}\nAccount verification code: ${code}\nThis code expires in ${expiryMinutes} minutes.\n`);

  if (!env.SMTP_HOST) {
    if (env.NODE_ENV === 'development') {
      logCode();
      return { delivered: false, developmentCodeLogged: true };
    }
    throw new Error('SMTP email delivery is not configured.');
  }

  const delivered = await deliver(email, {
    from: mailFrom(),
    to: email,
    subject: `${code} is your SmartPark verification code`,
    text: `Welcome to SmartPark. Your verification code is ${code}. Enter it in SmartPark to activate your account. It expires in ${expiryMinutes} minutes and can be used only once. If you did not create this account, you can ignore this email.`,
    html: `<div style="font-family:Arial,sans-serif;line-height:1.6;color:#20312b;max-width:520px"><h2>Verify your SmartPark account</h2><p>Enter this code in SmartPark to activate your account.</p><div style="font-size:30px;letter-spacing:8px;font-weight:800;padding:16px 20px;border-radius:10px;background:#eef5f3;color:#1f6b62;text-align:center">${code}</div><p>This code expires in ${expiryMinutes} minutes and can be used only once.</p><p>If you did not create this account, you can safely ignore this email.</p></div>`
  }, logCode);
  return { delivered, developmentCodeLogged: !delivered };
}

export async function sendPasswordResetOtpEmail(email, otp) {
  const expiryMinutes = 10;
  const logCode = () => console.info(`\n[SmartPark development email]\nTo: ${email}\nPassword reset code: ${otp}\nThis code expires in ${expiryMinutes} minutes.\n`);
  if (!env.SMTP_HOST) {
    if (env.NODE_ENV === 'development') {
      logCode();
      return { delivered: false, developmentCodeLogged: true };
    }
    throw new Error('SMTP email delivery is not configured.');
  }

  const delivered = await deliver(email, {
    from: mailFrom(),
    to: email,
    subject: 'Your SmartPark password reset code',
    text: `Your SmartPark password reset code is ${otp}. It expires in ${expiryMinutes} minutes and can be used only once. If you did not request this code, you can ignore this email.`,
    html: `<div style="font-family:Arial,sans-serif;line-height:1.6;color:#20312b;max-width:520px"><h2>Reset your SmartPark password</h2><p>Enter this one-time code in SmartPark to choose a new password.</p><div style="font-size:30px;letter-spacing:8px;font-weight:800;padding:16px 20px;border-radius:10px;background:#f0f7f2;color:#176e4d;text-align:center">${otp}</div><p>This code expires in ${expiryMinutes} minutes and can be used only once.</p><p>If you did not request this code, you can safely ignore this email.</p></div>`
  }, logCode);
  return { delivered, developmentCodeLogged: !delivered };
}

/**
 * Sends through SMTP (Gmail or any provider). In local development a failed send (for example a
 * wrong App Password) also prints the link or code to the API terminal so testing is not blocked;
 * elsewhere the error is passed on as before.
 */
async function deliver(email, message, logFallback) {
  try {
    await getSmtpTransport().sendMail({ ...message, to: email });
    return true;
  } catch (error) {
    if (env.NODE_ENV !== 'development') throw error;
    console.error(`SmartPark email to ${email} could not be sent (${error.code ?? 'SMTP_ERROR'}: ${error.message}). Showing it here instead:`);
    logFallback();
    return false;
  }
}
