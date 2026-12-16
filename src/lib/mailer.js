import nodemailer from 'nodemailer';
import { config } from '../config.js';

const transport = config.smtpUrl ? nodemailer.createTransport(config.smtpUrl) : null;

/** Returns true only if the mail was handed to an SMTP server. Never throws. */
export async function sendMail(to, subject, text) {
  if (!transport) {
    if (config.production) console.error(`SMTP_URL is not set, email "${subject}" was not sent`);
    else console.log(`\n[email not sent, SMTP_URL is empty]\nTo: ${to}\nSubject: ${subject}\n${text}\n`);
    return false;
  }
  try {
    await transport.sendMail({ from: config.mailFrom, to, subject, text });
    return true;
  } catch (e) {
    console.error(`Email "${subject}" failed:`, e.message);
    return false;
  }
}
