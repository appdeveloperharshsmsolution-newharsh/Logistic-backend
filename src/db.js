import pg from 'pg';
import { config } from './config.js';

pg.types.setTypeParser(1082, (v) => v);        // date → 'YYYY-MM-DD'
pg.types.setTypeParser(1700, parseFloat);      // numeric → number
pg.types.setTypeParser(20, Number);            // bigint → number

export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  options: `-c timezone=${config.timezone}`,   // "2026-12-16T06:00" from a form means local company time
});
pool.on('error', (e) => console.error('Idle database connection failed:', e.message));

const camel = (s) => s.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
export const snake = (s) => s.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
export const toApi = (row) => row && Object.fromEntries(Object.entries(row).map(([k, v]) => [camel(k), v]));

/** Run a query, get camelCase rows. `c` is a client inside tx(), or the pool. */
export const rows = async (c, sql, params) => (await c.query(sql, params)).rows.map(toApi);
export const one = async (c, sql, params) => (await rows(c, sql, params))[0];

export async function tx(fn) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const result = await fn(c);
    await c.query('COMMIT');
    return result;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

// Column names only ever come from our own zod schemas, never from raw request keys.
const entries = (data) => Object.entries(data).filter(([, v]) => v !== undefined);

export async function insert(c, table, data) {
  const e = entries(data);
  return one(c, `INSERT INTO ${table} (${e.map(([k]) => snake(k))}) VALUES (${e.map((_, i) => `$${i + 1}`)}) RETURNING *`, e.map(([, v]) => v));
}

export async function update(c, table, id, data) {
  const e = entries(data);
  const set = [...e.map(([k], i) => `${snake(k)} = $${i + 2}`), 'updated_at = now()'];
  return one(c, `UPDATE ${table} SET ${set} WHERE id = $1 RETURNING *`, [id, ...e.map(([, v]) => v)]);
}
