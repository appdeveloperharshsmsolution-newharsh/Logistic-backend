import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
dotenv.config({ path: path.join(ROOT, '.env'), quiet: true });

const env = process.env;
if (!env.DATABASE_URL) throw new Error('DATABASE_URL is missing. Copy .env.example to .env and fill it in.');

export const config = {
  databaseUrl: env.DATABASE_URL,
  port: Number(env.PORT) || 4000,
  production: env.NODE_ENV === 'production',
  timezone: env.APP_TIMEZONE || 'Asia/Kolkata',
  frontendUrls: (env.FRONTEND_URL || 'http://localhost:3000').split(',').map((s) => s.trim().replace(/\/$/, '')),
  trustProxy: Number(env.TRUST_PROXY) || 0,
  uploadDir: path.resolve(ROOT, env.UPLOAD_DIR || 'uploads'),
  seedPassword: env.SEED_PASSWORD || 'Fleet@12345',
  // Loads the demo data (one user per role) into an empty database on start, even in production. For demo deployments only.
  demoData: env.DEMO_DATA === 'true',
  smtpUrl: env.SMTP_URL || '',
  mailFrom: env.MAIL_FROM || 'FleetFlow <no-reply@example.com>',
};
