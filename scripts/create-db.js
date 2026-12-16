import pg from 'pg';
import { config } from '../src/config.js';

const url = new URL(config.databaseUrl);
const name = decodeURIComponent(url.pathname.slice(1));
url.pathname = '/postgres';
const client = new pg.Client({ connectionString: url.href });
try {
  await client.connect();
  const { rowCount } = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
  if (rowCount) console.log(`Database "${name}" already exists`);
  else {
    await client.query(`CREATE DATABASE ${pg.escapeIdentifier(name)} ENCODING 'UTF8' TEMPLATE template0`);
    console.log(`Created database "${name}"`);
  }
} catch (e) {
  console.error(e.code === '28P01' ? 'Wrong PostgreSQL user or password. Fix DATABASE_URL in .env.' : `Could not create the database: ${e.message || e.code}`);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}
