import { app } from './app.js';
import { config } from './config.js';
import { pool } from './db.js';
import { startJobs } from './jobs.js';
import { seed } from '../scripts/seed.js';
import { seedApp } from '../scripts/seed-app.js';

try {
  await pool.query('SELECT 1 FROM settings LIMIT 1');
} catch (e) {
  const hint = { '28P01': 'Wrong PostgreSQL password in .env (DATABASE_URL).', '3D000': 'Database not found. Run: npm run db:setup', '42P01': 'Tables not found. Run: npm run db:migrate' }[e.code];
  console.error(hint ?? `Cannot reach PostgreSQL: ${e.message || e.code}`);
  process.exit(1);
}

if (config.demoData) {
  if (await seed()) console.log('Demo data loaded (DEMO_DATA=true)');
  if (await seedApp()) console.log('Mobile app demo data loaded (DEMO_DATA=true)');
}

const jobs = startJobs();
const server = app.listen(config.port, (err) => {
  if (err) {
    console.error(err.code === 'EADDRINUSE' ? `Port ${config.port} is already in use` : err);
    process.exit(1);
  }
  console.log(`FleetFlow API running on http://localhost:${config.port}/api`);
});

const stop = () => {
  clearInterval(jobs);
  server.close(() => pool.end().then(() => process.exit(0)));
  setTimeout(() => process.exit(1), 10_000).unref();
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
