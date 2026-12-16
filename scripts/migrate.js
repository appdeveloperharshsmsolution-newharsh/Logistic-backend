import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT } from '../src/config.js';
import { pool, tx } from '../src/db.js';

/** Runs each new file in db/migrations once, in name order. Add changes as 003_….sql, never edit old files. */
export async function migrate() {
  const dir = path.join(ROOT, 'db', 'migrations');
  const files = (await fs.readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  await tx(async (c) => {
    await c.query('SELECT pg_advisory_xact_lock(420002)');
    await c.query('CREATE TABLE IF NOT EXISTS migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    const done = new Set((await c.query('SELECT name FROM migrations')).rows.map((r) => r.name));
    for (const f of files.filter((x) => !done.has(x))) {
      await c.query(await fs.readFile(path.join(dir, f), 'utf8'));
      await c.query('INSERT INTO migrations (name) VALUES ($1)', [f]);
      console.log(`Applied ${f}`);
    }
  });
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await migrate();
    console.log('Database is up to date');
  } catch (e) {
    console.error('Migration failed:', e.message || e.code);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
