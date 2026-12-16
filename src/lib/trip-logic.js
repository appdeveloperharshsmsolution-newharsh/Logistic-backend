import { one, update } from '../db.js';
import { badRequest, conflict } from './errors.js';
import { lock } from './crud.js';
import { notify } from './notify.js';

/** Can this vehicle and driver take this load at this time? Locks both so two requests can't book them at once. */
export async function checkAssignment(c, { vehicleId, driverId, weightTons, startAt, endAt, tripId = '' }) {
  const v = await lock(c, 'vehicles', vehicleId);
  const d = await lock(c, 'drivers', driverId);
  if (['Inactive', 'In Maintenance'].includes(v.status)) throw conflict(`${v.registration} is ${v.status.toLowerCase()}`);
  if (d.status === 'Suspended') throw conflict(`${d.name} is suspended`);
  if (weightTons > v.capacityTons) throw badRequest(`${v.registration} carries at most ${v.capacityTons} tons`, { fields: { weightTons: 'Over vehicle capacity' } });
  if (!startAt) return;

  const { expired } = await one(c, 'SELECT $1::date < ($2::timestamptz)::date AS expired', [d.licenseExpiry, endAt]);
  if (expired) throw conflict(`${d.name}'s licence expires on ${d.licenseExpiry}, before this trip ends`);
  const clash = await one(c, `
    SELECT id, vehicle_id FROM trips
    WHERE (vehicle_id = $1 OR driver_id = $2) AND id <> $3 AND status IN ('Scheduled','In Transit','Delayed')
      AND start_at < $5::timestamptz AND end_at > $4::timestamptz LIMIT 1`, [vehicleId, driverId, tripId, startAt, endAt]);
  if (clash) throw conflict(`${clash.vehicleId === vehicleId ? v.registration : d.name} is already booked on ${clash.id} at that time`);
}

const NEXT = {
  Scheduled: ['In Transit', 'Cancelled'],
  'In Transit': ['Delayed', 'Delivered', 'Cancelled'],
  Delayed: ['In Transit', 'Delivered', 'Cancelled'],
  Delivered: [],
  Cancelled: [],
};

export function assertNext(map, from, to) {
  if (!map[from].includes(to)) throw conflict(`Cannot change status from ${from} to ${to}`);
}

/** Moves a trip to a new status and keeps the driver, vehicle and dispatch in step. `trip` must be locked. */
export async function setTripStatus(c, trip, status) {
  assertNext(NEXT, trip.status, status);
  const changes = { status };

  if (trip.status === 'Scheduled' && status === 'In Transit') {
    const v = await lock(c, 'vehicles', trip.vehicleId);
    const d = await lock(c, 'drivers', trip.driverId);
    if (['Inactive', 'In Maintenance'].includes(v.status)) throw conflict(`${v.registration} is ${v.status.toLowerCase()}`);
    if (d.status === 'Suspended') throw conflict(`${d.name} is suspended`);
    const busy = await one(c, `SELECT id, vehicle_id FROM trips WHERE (vehicle_id = $1 OR driver_id = $2) AND status IN ('In Transit','Delayed') LIMIT 1`, [v.id, d.id]);
    if (busy) throw conflict(`${busy.vehicleId === v.id ? v.registration : d.name} is still on ${busy.id}`);
    await c.query(`UPDATE drivers SET status = 'On Trip' WHERE id = $1`, [d.id]);
    await c.query(`UPDATE vehicles SET status = 'Active' WHERE id = $1`, [v.id]);
    await c.query(`UPDATE dispatches SET status = 'Dispatched', updated_at = now() WHERE trip_id = $1`, [trip.id]);
  }

  if (status === 'Delivered' || status === 'Cancelled') {
    if (status === 'Delivered') Object.assign(changes, { progress: 100, deliveredAt: new Date() });
    if (trip.status === 'Scheduled') {
      await c.query('DELETE FROM dispatches WHERE trip_id = $1', [trip.id]); // cancelled before it left
    } else {
      await c.query(`UPDATE drivers SET status = 'Available' WHERE id = $1 AND status = 'On Trip'`, [trip.driverId]);
      await c.query(`UPDATE dispatches SET status = 'Completed', updated_at = now() WHERE trip_id = $1`, [trip.id]);
    }
  }
  if (status === 'Delayed') {
    await notify(c, {
      type: 'alert', module: 'Trips', toggle: 'n_delay', link: `/trips/${trip.id}`,
      title: `Trip ${trip.id} delayed`, message: `${trip.customer} shipment is running behind schedule.`,
    });
  }
  return update(c, 'trips', trip.id, changes);
}
