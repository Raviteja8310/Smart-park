import nodemailer from 'nodemailer';
import { env } from '../config/env.js';

/**
 * Shared SMTP connection for every email SmartPark sends (verification links, password reset
 * codes, booking and account notifications). Configured from SMTP_* in .env — for Gmail:
 * SMTP_HOST=smtp.gmail.com, SMTP_PORT=465, SMTP_SECURE=true, SMTP_USER=<gmail address>,
 * SMTP_PASSWORD=<16-character Google App Password>.
 */
export const smtpConfigured = () => Boolean(env.SMTP_HOST);

let transport;
export function getSmtpTransport() {
  if (!smtpConfigured()) return null;
  if (!transport) {
    // Google shows App Passwords in groups of four ("abcd efgh ijkl mnop"); accept them as pasted.
    const pass = /(^|\.)gmail\.com$|googlemail\.com$/i.test(env.SMTP_HOST) ? env.SMTP_PASSWORD.replace(/\s+/g, '') : env.SMTP_PASSWORD;
    transport = nodemailer.createTransport({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      secure: env.SMTP_SECURE,
      auth: env.SMTP_USER ? { user: env.SMTP_USER, pass } : undefined,
      connectionTimeout: 15000,
      greetingTimeout: 15000,
      socketTimeout: 30000
    });
  }
  return transport;
}

/** Sender address. Gmail only sends as the signed-in account, so the built-in placeholder
 *  sender is replaced by "SmartPark <SMTP_USER>" when no real MAIL_FROM is configured. */
export function mailFrom() {
  const placeholder = !env.MAIL_FROM || /smartpark\.local/i.test(env.MAIL_FROM);
  return placeholder && env.SMTP_USER ? `SmartPark <${env.SMTP_USER}>` : env.MAIL_FROM;
}
