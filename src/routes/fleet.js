import { crud } from '../lib/crud.js';
import { badRequest, conflict } from '../lib/errors.js';
import { notify, rupees } from '../lib/notify.js';
import { bool, date, email, int, num, oneOf, opt, str, z } from '../lib/validate.js';
import { one } from '../db.js';

export const vehicles = crud({
  table: 'vehicles', module: 'Vehicles', sort: 'id',
  search: ['id', 'registration', 'make', 'model', 'type'],
  filters: ['status', 'type', 'fuelType', 'driverId'],
  schema: z.object({
    registration: str(20).toUpperCase(), make: str(60), model: str(60), year: int(1990, 2100),
    type: oneOf('Tipper', 'Container', 'Box Truck', 'Trailer', 'Tanker', 'Mini Truck', 'Pickup'),
    capacityTons: num(0.01, 500), fuelType: oneOf('Diesel', 'Petrol', 'CNG', 'Electric'),
    status: oneOf('Active', 'In Maintenance', 'Idle', 'Inactive').optional(), odometerKm: num().optional(),
    driverId: opt(str()), insuranceExpiry: date, fitnessExpiry: opt(date), vin: opt(str(40)), notes: opt(str(2000)),
  }),
  async before(c, data, old) {
    // Giving a driver a new vehicle takes them off the previous one.
    if (data.driverId) await c.query('UPDATE vehicles SET driver_id = NULL WHERE driver_id = $1 AND id <> $2', [data.driverId, old?.id ?? '']);
  },
});

export const drivers = crud({
  table: 'drivers', view: 'driver_view', module: 'Drivers', sort: 'id',
  search: ['id', 'name', 'phone', 'email', 'license_no'],
  filters: ['status', 'vehicleId'],
  schema: z.object({
    name: str(), phone: str(30), email: opt(email), address: opt(str(500)), joinedOn: opt(date),
    licenseNo: str(40).toUpperCase(), licenseExpiry: date, licenseType: oneOf('LMV', 'HMV', 'HGMV', 'HPMV').optional(),
    experienceYears: int(0, 70).optional(), status: oneOf('Available', 'On Trip', 'Off Duty', 'Suspended').optional(),
    rating: num(0, 5).optional(), emergencyName: opt(str()), emergencyPhone: opt(str(30)), vehicleId: opt(str()),
  }),
  async before(_c, data) { delete data.vehicleId; }, // stored on the vehicle, see after()
  async after(c, row, data) {
    if (data.vehicleId === undefined) return;
    await c.query('UPDATE vehicles SET driver_id = NULL WHERE driver_id = $1 AND id IS DISTINCT FROM $2', [row.id, data.vehicleId]);
    if (data.vehicleId) {
      const done = await c.query('UPDATE vehicles SET driver_id = $1 WHERE id = $2', [row.id, data.vehicleId]);
      if (!done.rowCount) throw badRequest(`Vehicle ${data.vehicleId} does not exist`);
    }
  },
});

const stopsFromForm = (req, _res, next) => {
  // The route form sends stop_0, stop_1 …
  const keys = Object.keys(req.body ?? {}).filter((k) => /^stop_\d+$/.test(k)).sort((a, b) => a.slice(5) - b.slice(5));
  if (keys.length) req.body.stops = keys.map((k) => req.body[k]);
  if (Array.isArray(req.body?.stops)) req.body.stops = req.body.stops.filter((s) => typeof s !== 'string' || s.trim());
  next();
};
export const routes = [stopsFromForm, crud({
  table: 'routes', module: 'Routes', sort: 'id',
  search: ['id', 'name', 'origin', 'destination'], filters: ['active'],
  schema: z.object({
    name: str(), origin: str(), destination: str(), distanceKm: num(0.1, 20000), estHours: num(0.1, 1000),
    stops: z.array(str()).max(50).optional(), tollCost: num().optional(), active: bool.optional(),
  }),
})];

export const fuel = crud({
  table: 'fuel_records', view: 'fuel_view', module: 'Fuel', sort: 'date DESC', dateColumn: 'date',
  search: ['id', 'registration', 'driver_name', 'station', 'bill_no'],
  filters: ['vehicleId', 'driverId', 'paymentMode'],
  schema: z.object({
    vehicleId: str(), driverId: str(), date, liters: num(0.01, 5000), pricePerLiter: num(0.01, 1000), odometerKm: num(),
    station: str(), paymentMode: oneOf('Fuel Card', 'UPI', 'Cash', 'Credit'), billNo: opt(str(60)), notes: opt(str(2000)),
  }),
  async before(c, data) {
    if (!data.vehicleId) return;
    const v = await one(c, 'SELECT fuel_type FROM vehicles WHERE id = $1', [data.vehicleId]);
    if (v?.fuelType === 'Electric') throw badRequest('Electric vehicles do not take fuel');
  },
  async after(c, row) { // keep the vehicle odometer up to date
    await c.query('UPDATE vehicles SET odometer_km = GREATEST(odometer_km, $2) WHERE id = $1', [row.vehicleId, row.odometerKm]);
  },
});

export const expenses = crud({
  table: 'expenses', view: 'expense_view', module: 'Expenses', sort: 'date DESC', dateColumn: 'date',
  search: ['id', 'category', 'description', 'paid_by', 'registration'],
  filters: ['status', 'category', 'vehicleId', 'tripId', 'paidBy'],
  schema: z.object({
    category: oneOf('Toll', 'Driver Allowance', 'Repairs', 'Parking', 'Loading/Unloading', 'Permits', 'Office', 'Insurance', 'Other'),
    description: str(1000), amount: num(0.01), date, vehicleId: opt(str()), tripId: opt(str()), paidBy: str(),
    status: oneOf('Pending', 'Approved', 'Rejected').optional(),
  }),
  async after(c, row, _data, old) {
    if (old || row.status !== 'Pending') return;
    await notify(c, {
      type: 'info', module: 'Expenses', toggle: 'n_expense', link: `/expenses/${row.id}/edit`,
      title: 'Expense awaiting approval', message: `${row.paidBy} submitted ${rupees(row.amount)} for ${row.category}.`,
    });
  },
  beforeDelete(_c, row) {
    if (row.status === 'Approved') throw conflict('Approved expenses cannot be deleted. Reject it first.');
  },
});
