import { Router } from 'express';
import { insert, one, pool, rows, tx, update } from '../db.js';
import { can } from '../middleware/auth.js';
import { crud, find, lock } from '../lib/crud.js';
import { badRequest, conflict } from '../lib/errors.js';
import { assertNext, checkAssignment, setTripStatus } from '../lib/trip-logic.js';
import { dateTime, int, num, oneOf, opt, parse, str, z } from '../lib/validate.js';

// ───────────── Trips ─────────────
export const trips = Router();
trips.use((req, _res, next) => { // the trip form calls these fields "start" and "end"
  if (req.body?.start !== undefined) req.body.startAt ??= req.body.start;
  if (req.body?.end !== undefined) req.body.endAt ??= req.body.end;
  next();
});
trips.patch('/:id/status', can('Trips', 'edit'), async (req, res) => {
  const { status } = parse(z.object({ status: oneOf('In Transit', 'Delayed', 'Delivered', 'Cancelled') }), req.body);
  await tx(async (c) => setTripStatus(c, await lock(c, 'trips', req.params.id), status));
  res.json(await find(pool, 'trip_view', req.params.id));
});
trips.use(crud({
  table: 'trips', view: 'trip_view', module: 'Trips', sort: 'start_at DESC', dateColumn: 'start_at',
  search: ['id', 'customer', 'cargo', 'registration', 'driver_name', 'route_name'],
  filters: ['status', 'vehicleId', 'driverId', 'routeId', 'customer'],
  schema: z.object({
    routeId: str(), vehicleId: str(), driverId: str(), customer: str(), contact: opt(str(60)), cargo: str(), weightTons: num(0.01, 500),
    ewayBill: opt(str(40)), startAt: dateTime, endAt: dateTime, freight: num(), notes: opt(str(2000)), progress: int(0, 100).optional(),
  }),
  async before(c, data, old) {
    const t = { ...old, ...data };
    const { ok, moved } = await one(c,
      'SELECT $2::timestamptz >= $1::timestamptz AS ok, $1::timestamptz IS DISTINCT FROM $3::timestamptz AS moved',
      [t.startAt, t.endAt, old?.startAt ?? null]);
    if (!ok) throw badRequest('Expected delivery must be after the start', { fields: { endAt: 'Must be after the start' } });

    if (!old) delete data.progress;
    else if (data.progress !== undefined && data.progress !== old.progress && !['In Transit', 'Delayed'].includes(old.status)) {
      throw conflict('Progress can only change while the trip is running');
    }
    if (old && old.status !== 'Scheduled') {
      if (moved || ['routeId', 'vehicleId', 'driverId'].some((k) => t[k] !== old[k])) {
        throw conflict(`This trip is ${old.status}. Its route, vehicle, driver and start can no longer change.`);
      }
      return;
    }
    if (t.routeId !== old?.routeId) {
      const r = await one(c, 'SELECT active FROM routes WHERE id = $1', [t.routeId]);
      if (!r) throw badRequest(`Route ${t.routeId} does not exist`);
      if (!r.active) throw conflict('This route is inactive');
    }
    await checkAssignment(c, { ...t, tripId: old?.id });
  },
  async after(c, row, _data, old) {
    if (old?.status === 'Scheduled') await c.query('UPDATE dispatches SET vehicle_id = $2, driver_id = $3 WHERE trip_id = $1', [row.id, row.vehicleId, row.driverId]);
  },
  beforeDelete(_c, t) {
    if (!['Scheduled', 'Cancelled'].includes(t.status)) throw conflict(`A trip that is ${t.status} cannot be deleted`);
  },
}));

// ───────────── Dispatch ─────────────
const DISPATCH_NEXT = { Pending: ['Assigned'], Assigned: ['Dispatched', 'Pending'], Dispatched: ['Completed'], Completed: [] };
export const dispatches = Router();
dispatches.patch('/:id/status', can('Dispatch', 'edit'), async (req, res) => {
  const { status } = parse(z.object({ status: oneOf('Pending', 'Assigned', 'Dispatched', 'Completed') }), req.body);
  await tx(async (c) => {
    // Lock the trip before its dispatch, the same order setTripStatus uses.
    const { tripId } = await find(c, 'dispatches', req.params.id);
    const trip = tripId && (await lock(c, 'trips', tripId));
    const d = await lock(c, 'dispatches', req.params.id);
    assertNext(DISPATCH_NEXT, d.status, status);
    if (status === 'Assigned' && !(d.vehicleId && d.driverId)) throw conflict('Choose a vehicle and a driver first');
    if (status === 'Dispatched' && trip) return setTripStatus(c, trip, 'In Transit'); // also marks this dispatch
    if (status === 'Dispatched') await checkAssignment(c, d);
    if (status === 'Completed' && trip) throw conflict(`Mark trip ${trip.id} as Delivered to complete this dispatch`);
    return update(c, 'dispatches', d.id, { status });
  });
  res.json(await find(pool, 'dispatch_view', req.params.id));
});
dispatches.use(crud({
  table: 'dispatches', view: 'dispatch_view', module: 'Dispatch', sort: 'scheduled_at DESC', dateColumn: 'scheduled_at',
  search: ['id', 'trip_id', 'registration', 'driver_name', 'customer', 'notes'],
  filters: ['status', 'priority', 'vehicleId', 'driverId', 'tripId'],
  schema: z.object({
    tripId: opt(str()), vehicleId: opt(str()), driverId: opt(str()), scheduledAt: dateTime,
    priority: oneOf('Low', 'Normal', 'High', 'Urgent').optional(), dock: opt(str()), notes: opt(str(2000)),
  }),
  async before(c, data, old) {
    const d = { ...old, ...data };
    if (old && !['Pending', 'Assigned'].includes(old.status)) {
      if (['tripId', 'vehicleId', 'driverId'].some((k) => (d[k] ?? null) !== (old[k] ?? null))) throw conflict(`This dispatch is already ${old.status}`);
      return;
    }
    if (d.tripId) {
      const trip = await lock(c, 'trips', d.tripId);
      if (trip.status !== 'Scheduled') throw conflict(`${trip.id} is ${trip.status}, only scheduled trips can be dispatched`);
      // Nothing chosen: use the vehicle and driver already planned on the trip.
      data.vehicleId = d.vehicleId ||= trip.vehicleId;
      data.driverId = d.driverId ||= trip.driverId;
      await checkAssignment(c, { ...trip, vehicleId: d.vehicleId, driverId: d.driverId, tripId: trip.id });
      await update(c, 'trips', trip.id, { vehicleId: d.vehicleId, driverId: d.driverId });
    } else if (d.vehicleId && d.driverId) {
      await checkAssignment(c, d);
    }
    data.status = d.vehicleId && d.driverId ? 'Assigned' : 'Pending';
  },
  beforeDelete(_c, d) {
    if (['Dispatched', 'Completed'].includes(d.status)) throw conflict(`A dispatch that is ${d.status} cannot be deleted`);
  },
}));

// ───────────── Live tracking ─────────────
export const tracking = Router();
tracking.get('/live', can('Tracking', 'view'), async (_req, res) => {
  const live = await rows(pool, `
    SELECT t.id, t.status, t.progress, t.customer, t.route_id, t.route_name, t.origin, t.destination, t.distance_km, t.end_at,
           t.vehicle_id, t.registration, t.driver_id, t.driver_name, t.driver_phone,
           round(t.distance_km * (100 - t.progress) / 100) AS remaining_km,
           p.lat, p.lng, p.speed_kmh, p.heading, p.recorded_at
    FROM trip_view t
    LEFT JOIN LATERAL (SELECT * FROM vehicle_positions p WHERE p.vehicle_id = t.vehicle_id ORDER BY recorded_at DESC LIMIT 1) p ON true
    WHERE t.status IN ('In Transit','Delayed') ORDER BY t.start_at`);
  const parked = await rows(pool, `
    SELECT id, registration, type, status FROM vehicles v
    WHERE status <> 'Inactive' AND NOT EXISTS (SELECT 1 FROM trips t WHERE t.vehicle_id = v.id AND t.status IN ('In Transit','Delayed')) ORDER BY id`);
  res.json({ live, parked, updatedAt: new Date() });
});
tracking.get('/trips/:id/path', can('Tracking', 'view'), async (req, res) => {
  await find(pool, 'trips', req.params.id);
  res.json({ data: await rows(pool, 'SELECT lat, lng, speed_kmh, heading, recorded_at FROM vehicle_positions WHERE trip_id = $1 ORDER BY recorded_at DESC LIMIT 5000', [req.params.id]) });
});
tracking.post('/positions', can('Tracking', 'create'), async (req, res) => {
  const { progress, ...p } = parse(z.object({
    vehicleId: str(), lat: num(-90, 90), lng: num(-180, 180), speedKmh: num(0, 300).optional(), heading: num(0, 360).optional(), progress: int(0, 100).optional(),
  }), req.body);
  const row = await tx(async (c) => {
    const trip = await one(c, `SELECT id FROM trips WHERE vehicle_id = $1 AND status IN ('In Transit','Delayed')`, [p.vehicleId]);
    if (trip && progress !== undefined) await update(c, 'trips', trip.id, { progress });
    return insert(c, 'vehicle_positions', { ...p, tripId: trip?.id });
  });
  res.status(201).json(row);
});
