import { pool } from '../db.js';

export const getSettings = async (key, c = pool) => (await c.query('SELECT value FROM settings WHERE key = $1', [key])).rows[0]?.value ?? {};

/** `toggle` is a switch in Settings › General (e.g. n_delay); `key` prevents duplicates. */
export async function notify(c, { type, title, message, module, link, key, toggle }) {
  if (toggle && !(await getSettings('general', c))[toggle]) return;
  await c.query(
    `INSERT INTO notifications (type, title, message, module, link, dedupe_key) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (dedupe_key) DO NOTHING`,
    [type, title, message, module, link ?? null, key ?? null],
  );
}

export const rupees = (n) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(n);
