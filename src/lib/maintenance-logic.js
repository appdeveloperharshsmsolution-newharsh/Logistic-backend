import { one } from '../db.js';

/** Takes the vehicle off the road. Returns the trip it is still out on, if any (and then changes nothing). */
export async function blockVehicle(c, job) {
  await c.query('SELECT 1 FROM vehicles WHERE id = $1 FOR UPDATE', [job.vehicleId]);
  const trip = await one(c, `SELECT id FROM trips WHERE vehicle_id = $1 AND status IN ('In Transit','Delayed') LIMIT 1`, [job.vehicleId]);
  if (trip) return trip;
  await c.query(`UPDATE vehicles SET status = 'In Maintenance' WHERE id = $1`, [job.vehicleId]);
  await c.query('UPDATE maintenance SET blocked = true WHERE id = $1', [job.id]);
  return undefined;
}

/** Puts the vehicle back on the road unless another job is still holding it. */
export async function releaseVehicle(c, job) {
  if (!job.blocked) return;
  await c.query('UPDATE maintenance SET blocked = false WHERE id = $1', [job.id]);
  await c.query(`UPDATE vehicles v SET status = 'Active' WHERE id = $1 AND status = 'In Maintenance'
    AND NOT EXISTS (SELECT 1 FROM maintenance m WHERE m.vehicle_id = v.id AND m.blocked)`, [job.vehicleId]);
}

/** Creates the follow-up of a repeating service. `due` is a trusted SQL expression for its date. */
export async function scheduleNext(c, id, due) {
  await c.query(`INSERT INTO maintenance (vehicle_id, type, description, scheduled_date, vendor, vendor_phone, cost, priority, repeat, remind_days, block_vehicle)
    SELECT vehicle_id, type, description, ${due}, vendor, vendor_phone, cost, priority, repeat, remind_days, block_vehicle FROM maintenance WHERE id = $1`, [id]);
  await c.query('UPDATE maintenance SET repeat_done = true WHERE id = $1', [id]);
}
