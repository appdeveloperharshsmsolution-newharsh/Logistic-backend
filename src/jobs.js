import { rows, tx } from './db.js';
import { lock } from './lib/crud.js';
import { blockVehicle, scheduleNext } from './lib/maintenance-logic.js';
import { getSettings, notify } from './lib/notify.js';
import { setTripStatus } from './lib/trip-logic.js';

/** Flags late trips, warns about expiring papers and due services. Safe to run as often as you like. */
export const runChecks = () => tx(async (c) => {
  // Only one server instance at a time.
  const { rows: [{ ok }] } = await c.query('SELECT pg_try_advisory_xact_lock(420001) AS ok');
  if (!ok) return;
  const cfg = await getSettings('general', c);

  const late = await rows(c, `SELECT id FROM trips WHERE status = 'In Transit' AND end_at + make_interval(mins => $1) < now()`, [cfg.delay]);
  for (const { id } of late) {
    const trip = await lock(c, 'trips', id);
    if (trip.status === 'In Transit') await setTripStatus(c, trip, 'Delayed');
  }

  const papers = await rows(c, `
    SELECT *, to_char(due, 'DD Mon YYYY') AS due_text, due < current_date AS expired FROM (
      SELECT 'Insurance' AS what, registration AS who, 'Vehicles' AS module, '/vehicles/' || id AS link, id, insurance_expiry AS due FROM vehicles WHERE status <> 'Inactive'
      UNION ALL SELECT 'Fitness certificate', registration, 'Vehicles', '/vehicles/' || id, id, fitness_expiry FROM vehicles WHERE status <> 'Inactive'
      UNION ALL SELECT 'Driving licence', name, 'Drivers', '/drivers/' || id, id, license_expiry FROM drivers
    ) x WHERE due <= current_date + $1::int`, [cfg.expiry]);
  for (const p of papers) {
    await notify(c, {
      type: p.expired ? 'alert' : 'warning', module: p.module, link: p.link, toggle: 'n_expiry',
      key: `${p.what}:${p.id}:${p.due}:${p.expired ? 'expired' : 'soon'}`,
      title: p.expired ? `${p.what} expired` : `${p.what} expiring soon`,
      message: `${p.what} for ${p.who} ${p.expired ? 'expired' : 'expires'} on ${p.dueText}.`,
    });
  }

  const services = await rows(c, `SELECT m.*, v.registration, to_char(scheduled_date, 'DD Mon YYYY') AS due_text,
      scheduled_date < current_date AS overdue, scheduled_date <= current_date AS is_due
    FROM maintenance m JOIN vehicles v ON v.id = m.vehicle_id WHERE m.status = 'Scheduled' AND scheduled_date <= current_date + remind_days`);
  for (const m of services) {
    if (m.isDue && m.blockVehicle && !m.blocked) await blockVehicle(c, m); // waits while the vehicle is out on a trip
    await notify(c, {
      type: m.overdue ? 'alert' : 'warning', module: 'Maintenance', link: `/maintenance/${m.id}`, toggle: 'n_maint',
      key: `maintenance:${m.id}:${m.scheduledDate}:${m.overdue ? 'overdue' : 'soon'}`,
      title: m.overdue ? 'Maintenance overdue' : 'Maintenance due',
      message: `${m.type} for ${m.registration} ${m.overdue ? 'was' : 'is'} due on ${m.dueText}.`,
    });
  }

  // "Every 5,000 / 10,000 km" services: book the next one when the odometer gets there.
  const byDistance = await rows(c, `SELECT m.id FROM maintenance m JOIN vehicles v ON v.id = m.vehicle_id
    WHERE m.status = 'Completed' AND NOT m.repeat_done AND m.repeat LIKE 'Every%'
      AND v.odometer_km >= m.odometer_km + CASE m.repeat WHEN 'Every 5,000 km' THEN 5000 ELSE 10000 END`);
  for (const { id } of byDistance) await scheduleNext(c, id, 'current_date');

  await c.query('DELETE FROM sessions WHERE expires_at < now()');
});

export function startJobs(everyMinutes = 5) {
  const run = () => runChecks().catch((e) => console.error('Background checks failed:', e));
  run();
  return setInterval(run, everyMinutes * 60_000);
}
