import { Router } from 'express';
import { one, pool, rows } from '../db.js';
import { allowed, can } from '../middleware/auth.js';
import { date, oneOf } from '../lib/validate.js';
import { badRequest } from '../lib/errors.js';
import { myNotifications } from './admin.js';

/*
 * Revenue = freight of trips that have started (In Transit, Delayed, Delivered), by start date.
 * Expenses = fuel + completed maintenance + approved expenses (see cost_view).
 */
const EARNING = `t.status IN ('In Transit','Delayed','Delivered')`;

/** ?period=30d|3m|6m|12m (default 6m, whole calendar months) or ?from=&to= */
async function range(q) {
  if (q.from || q.to) {
    const r = { from: date.parse(q.from), to: date.parse(q.to) };
    if (r.to < r.from) throw badRequest('"to" is before "from"');
    return r;
  }
  const period = oneOf('30d', '3m', '6m', '12m').parse(q.period || '6m');
  return one(pool, period === '30d'
    ? 'SELECT current_date - 29 AS from, current_date AS to'
    : `SELECT (date_trunc('month', current_date) - interval '${parseInt(period, 10) - 1} months')::date AS from, current_date AS to`);
}

const monthly = ({ from, to }) => rows(pool, `
  SELECT to_char(m, 'Mon') AS month, extract(year FROM m)::int AS year,
    (SELECT COALESCE(sum(freight), 0) FROM trips t WHERE ${EARNING} AND start_at::date BETWEEN GREATEST(m::date, $1::date) AND LEAST(m_end, $2::date)) AS revenue,
    (SELECT COALESCE(sum(amount), 0) FROM cost_view c WHERE c.date BETWEEN GREATEST(m::date, $1::date) AND LEAST(m_end, $2::date)) AS expenses,
    (SELECT count(*) FROM trips t WHERE ${EARNING} AND start_at::date BETWEEN GREATEST(m::date, $1::date) AND LEAST(m_end, $2::date)) AS trips,
    (SELECT COALESCE(sum(liters), 0) FROM fuel_records f WHERE f.date BETWEEN GREATEST(m::date, $1::date) AND LEAST(m_end, $2::date)) AS fuel
  FROM (SELECT m, (m + interval '1 month' - interval '1 day')::date AS m_end
        FROM generate_series(date_trunc('month', $1::date::timestamp), $2::date::timestamp, interval '1 month') m) x ORDER BY m`, [from, to]);

function totals(months) {
  const sum = (k) => months.reduce((s, m) => s + m[k], 0);
  const revenue = sum('revenue');
  const expenses = sum('expenses');
  return { revenue, expenses, profit: revenue - expenses, marginPct: revenue ? Math.round(((revenue - expenses) / revenue) * 1000) / 10 : null, trips: sum('trips') };
}

export const reports = Router();
reports.use(can('Reports', 'view'));

reports.get('/overview', async (req, res) => {
  const period = await range(req.query);
  const months = await monthly(period);
  res.json({ period, totals: totals(months), monthly: months });
});

reports.get('/vehicles', async (req, res) => {
  const period = await range(req.query);
  const data = await rows(pool, `
    SELECT x.*, revenue - fuel - maintenance - other AS net, fuel + maintenance + other AS cost FROM (
      SELECT v.id, v.registration, v.type, v.status, v.odometer_km,
        (SELECT count(*) FROM trips t WHERE t.vehicle_id = v.id AND ${EARNING} AND start_at::date BETWEEN $1 AND $2) AS trips,
        (SELECT COALESCE(sum(freight), 0) FROM trips t WHERE t.vehicle_id = v.id AND ${EARNING} AND start_at::date BETWEEN $1 AND $2) AS revenue,
        COALESCE(sum(c.amount) FILTER (WHERE c.category = 'Fuel'), 0) AS fuel,
        COALESCE(sum(c.amount) FILTER (WHERE c.category = 'Maintenance'), 0) AS maintenance,
        COALESCE(sum(c.amount) FILTER (WHERE c.category NOT IN ('Fuel','Maintenance')), 0) AS other
      FROM vehicles v LEFT JOIN cost_view c ON c.vehicle_id = v.id AND c.date BETWEEN $1 AND $2
      GROUP BY v.id) x ORDER BY id`, [period.from, period.to]);
  res.json({ period, data, fleetByType: await rows(pool, 'SELECT type AS label, count(*) AS value FROM vehicles GROUP BY type ORDER BY value DESC, type') });
});

reports.get('/drivers', async (req, res) => {
  const period = await range(req.query);
  // On time = delivered by the expected time. Trips currently delayed count as late.
  const data = await rows(pool, `
    SELECT d.id, d.name, d.status, d.rating, d.trips_completed,
      count(t.id) AS trips,
      count(t.id) FILTER (WHERE t.status = 'Delivered') AS delivered,
      round(100.0 * count(t.id) FILTER (WHERE t.status = 'Delivered' AND t.delivered_at <= t.end_at)
        / NULLIF(count(t.id) FILTER (WHERE t.status IN ('Delivered','Delayed')), 0)) AS on_time_pct,
      COALESCE(sum(t.freight) FILTER (WHERE ${EARNING}), 0) AS freight,
      (SELECT COALESCE(sum(amount), 0) FROM expenses e WHERE e.paid_by = d.name AND e.status <> 'Rejected' AND e.date BETWEEN $1 AND $2) AS claims
    FROM driver_view d LEFT JOIN trips t ON t.driver_id = d.id AND t.start_at::date BETWEEN $1 AND $2
    GROUP BY d.id, d.name, d.status, d.rating, d.trips_completed ORDER BY d.id`, [period.from, period.to]);
  res.json({ period, data });
});

reports.get('/trips', async (req, res) => {
  const period = await range(req.query);
  const p = [period.from, period.to];
  const byStatus = await rows(pool, `SELECT s AS label, count(t.id) AS value FROM unnest(ARRAY['Delivered','In Transit','Scheduled','Delayed','Cancelled']) WITH ORDINALITY x(s, n)
    LEFT JOIN trips t ON t.status = s AND t.start_at::date BETWEEN $1 AND $2 GROUP BY s, n ORDER BY n`, p);
  const routes = await rows(pool, `SELECT r.id, r.name, r.distance_km, count(t.id) AS trips, COALESCE(sum(t.freight), 0) AS freight,
      round(sum(t.freight) / (r.distance_km * NULLIF(count(t.id), 0)), 1) AS revenue_per_km
    FROM routes r LEFT JOIN trips t ON t.route_id = r.id AND ${EARNING} AND t.start_at::date BETWEEN $1 AND $2 GROUP BY r.id ORDER BY r.id`, p);
  res.json({ period, total: byStatus.reduce((s, x) => s + x.value, 0), byStatus, routes, monthly: await monthly(period) });
});

reports.get('/financial', async (req, res) => {
  const period = await range(req.query);
  const months = await monthly(period);
  const receivables = await rows(pool, `SELECT id, customer, due_date, total, paid, balance, status FROM invoice_view WHERE status NOT IN ('Draft','Paid') ORDER BY due_date`);
  res.json({
    period,
    totals: { ...totals(months), receivables: receivables.reduce((s, i) => s + i.balance, 0) },
    monthly: months,
    breakdown: await rows(pool, 'SELECT category AS label, sum(amount) AS value FROM cost_view WHERE date BETWEEN $1 AND $2 GROUP BY category ORDER BY value DESC', [period.from, period.to]),
    receivables,
  });
});

// ───────────── Dashboard ─────────────
export const dashboard = Router();
dashboard.get('/', can('Dashboard', 'view'), async (req, res) => {
  const [vehicleStatus, driverStatus, months, liveTrips, upcomingMaintenance, alerts] = await Promise.all([
    rows(pool, `SELECT s AS label, count(v.id) AS value FROM unnest(ARRAY['Active','In Maintenance','Idle','Inactive']) WITH ORDINALITY x(s, n) LEFT JOIN vehicles v ON v.status = s GROUP BY s, n ORDER BY n`),
    rows(pool, 'SELECT status AS label, count(*) AS value FROM drivers GROUP BY status'),
    range({}).then(monthly),
    allowed(req.user, 'Trips') ? rows(pool, `SELECT id, customer, route_name, registration, driver_name, progress, status FROM trip_view WHERE status IN ('In Transit','Delayed') ORDER BY start_at DESC LIMIT 10`) : [],
    allowed(req.user, 'Maintenance') ? rows(pool, `SELECT id, type, vehicle_id, registration, scheduled_date, status FROM maintenance_view WHERE status <> 'Completed' ORDER BY scheduled_date LIMIT 10`) : [],
    myNotifications(req, { types: ['alert', 'warning'], limit: 4 }),
  ]);
  const of = (list, label) => list.find((x) => x.label === label)?.value ?? 0;
  const total = (list) => list.reduce((s, x) => s + x.value, 0);
  res.json({
    stats: {
      vehicles: total(vehicleStatus), activeVehicles: of(vehicleStatus, 'Active'),
      drivers: total(driverStatus), driversOnTrip: of(driverStatus, 'On Trip'), driversAvailable: of(driverStatus, 'Available'),
      month: months.at(-1),
    },
    vehicleStatus, monthly: months, liveTrips, upcomingMaintenance, alerts,
  });
});
