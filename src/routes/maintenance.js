import { Router } from 'express';
import { one, pool, tx, update } from '../db.js';
import { can } from '../middleware/auth.js';
import { crud, find, lock } from '../lib/crud.js';
import { conflict } from '../lib/errors.js';
import { blockVehicle, releaseVehicle, scheduleNext } from '../lib/maintenance-logic.js';
import { assertNext } from '../lib/trip-logic.js';
import { bool, date, int, num, oneOf, opt, parse, str, z } from '../lib/validate.js';

const NEXT = { Scheduled: ['In Progress'], 'In Progress': ['Completed'], Completed: [] };
const MONTHS = { Monthly: 1, Quarterly: 3, Yearly: 12 }; // "Every N km" repeats are created by jobs.js

export const maintenance = Router();
maintenance.patch('/:id/status', can('Maintenance', 'edit'), async (req, res) => {
  const { status, ...extra } = parse(z.object({
    status: oneOf('In Progress', 'Completed'), cost: num().optional(), odometerKm: num().optional(),
  }), req.body);
  await tx(async (c) => {
    const job = await lock(c, 'maintenance', req.params.id);
    assertNext(NEXT, job.status, status);
    if (status === 'In Progress') {
      const trip = await blockVehicle(c, job);
      if (trip) throw conflict(`The vehicle is still out on ${trip.id}`);
      await update(c, 'maintenance', job.id, { status, ...extra });
      return;
    }
    const { today, odometerKm } = await one(c, 'SELECT current_date AS today, odometer_km FROM vehicles WHERE id = $1', [job.vehicleId]);
    await update(c, 'maintenance', job.id, { status, completedDate: today, odometerKm, ...extra });
    await releaseVehicle(c, job);
    if (MONTHS[job.repeat]) await scheduleNext(c, job.id, `(current_date + interval '${MONTHS[job.repeat]} months')::date`);
  });
  res.json(await find(pool, 'maintenance_view', req.params.id));
});
maintenance.use(crud({
  table: 'maintenance', view: 'maintenance_view', module: 'Maintenance', sort: 'scheduled_date DESC', dateColumn: 'scheduled_date',
  search: ['id', 'registration', 'type', 'description', 'vendor'],
  filters: ['status', 'type', 'vehicleId', 'priority'],
  schema: z.object({
    vehicleId: str(),
    type: oneOf('Oil Change', 'Brake Service', 'Tyre Replacement', 'Engine Overhaul', 'Battery Check', 'General Service', 'Accident Repair', 'Other'),
    description: str(2000), scheduledDate: date, vendor: str(), vendorPhone: opt(str(30)), cost: num().optional(), odometerKm: opt(num()),
    priority: oneOf('Low', 'Normal', 'High', 'Urgent').optional(),
    repeat: oneOf('None', 'Every 5,000 km', 'Every 10,000 km', 'Monthly', 'Quarterly', 'Yearly').optional(),
    remindDays: int(0, 365).optional(), blockVehicle: bool.optional(),
  }),
  before(_c, data, old) {
    if (old && old.status !== 'Scheduled' && data.vehicleId && data.vehicleId !== old.vehicleId) throw conflict('The vehicle cannot change once the service has started');
  },
  async after(c, _row, _data, old) { // rescheduled or moved to another vehicle: free the one it was holding
    if (old?.status === 'Scheduled') await releaseVehicle(c, old);
  },
  async beforeDelete(c, job) {
    if (job.status === 'Completed') throw conflict('Completed services are part of the history and cannot be deleted');
    await releaseVehicle(c, job);
  },
}));
