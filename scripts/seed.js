// Loads the same demo data the admin panel ships with. Only runs on an empty database.
import { pathToFileURL } from 'node:url';
import bcrypt from 'bcryptjs';
import { config } from '../src/config.js';
import { insert, pool, tx } from '../src/db.js';
import { seedApp } from './seed-app.js';

// Each table: column names, then one array per row.
const table = (cols, ...data) => data.map((r) => Object.fromEntries(cols.split(' ').map((c, i) => [c, r[i]])));

const drivers = table('id name phone email licenseNo licenseExpiry experienceYears status rating joinedOn address trips',
  ['DR-201', 'Rajesh Kumar', '+91 98200 11223', 'rajesh.k@fleetflow.in', 'MH12 20150012345', '2028-04-11', 12, 'On Trip', 4.8, '2019-06-01', 'Hadapsar, Pune, MH', 642],
  ['DR-202', 'Suresh Patil', '+91 98220 44556', 'suresh.p@fleetflow.in', 'MH14 20170098765', '2027-02-09', 9, 'On Trip', 4.6, '2020-01-15', 'Chinchwad, Pune, MH', 488],
  ['DR-203', 'Amit Sharma', '+91 99300 77889', 'amit.s@fleetflow.in', 'MH04 20180034567', '2029-07-21', 7, 'Available', 4.4, '2021-03-10', 'Thane West, MH', 356],
  ['DR-204', 'Mohammed Irfan', '+91 97400 22334', 'irfan.m@fleetflow.in', 'KA05 20120056789', '2027-01-05', 15, 'On Trip', 4.9, '2018-08-20', 'Whitefield, Bengaluru, KA', 811],
  ['DR-205', 'Harpreet Singh', '+91 98110 55667', 'harpreet.s@fleetflow.in', 'DL01 20160078901', '2026-12-31', 10, 'Off Duty', 4.5, '2019-11-05', 'Dwarka, New Delhi, DL', 520],
  ['DR-206', 'Karthik R', '+91 94440 88990', 'karthik.r@fleetflow.in', 'TN09 20200011122', '2030-05-14', 4, 'Available', 4.2, '2022-07-01', 'T. Nagar, Chennai, TN', 198],
  ['DR-207', 'Vikram Meena', '+91 98290 33445', 'vikram.m@fleetflow.in', 'RJ14 20140045678', '2026-10-30', 11, 'Suspended', 3.6, '2020-04-12', 'Jaipur, RJ', 402]);

const vehicles = table('id registration make model year type capacityTons fuelType status odometerKm driverId insuranceExpiry fitnessExpiry vin',
  ['VH-1001', 'MH 12 AB 4521', 'Tata', 'Signa 4825.TK', 2022, 'Tipper', 25, 'Diesel', 'Active', 84210, 'DR-201', '2027-03-14', '2027-08-01', 'MAT448025N1234567'],
  ['VH-1002', 'MH 14 CD 7788', 'Ashok Leyland', 'Ecomet 1615', 2021, 'Container', 10, 'Diesel', 'Active', 121530, 'DR-202', '2027-01-22', '2026-12-30', 'MB1ECO1615M887766'],
  ['VH-1003', 'GJ 01 EF 3300', 'Eicher', 'Pro 3015', 2023, 'Box Truck', 9, 'Diesel', 'In Maintenance', 40120, null, '2027-06-10', '2028-02-11', 'MC2PRO3015P003300'],
  ['VH-1004', 'KA 05 GH 9012', 'BharatBenz', '2823R', 2020, 'Trailer', 28, 'Diesel', 'Active', 198400, 'DR-204', '2026-12-28', '2027-04-19', 'MEC2823R0L9012345'],
  ['VH-1005', 'DL 01 JK 5566', 'Mahindra', 'Blazo X 35', 2022, 'Tanker', 22, 'Diesel', 'Idle', 72300, null, '2027-09-05', '2027-11-30', 'MA1BLZX35N5566778'],
  ['VH-1006', 'TN 09 LM 1122', 'Tata', 'Ace Gold EV', 2024, 'Mini Truck', 1, 'Electric', 'Active', 15800, 'DR-206', '2027-10-02', '2029-10-02', 'MAT1ACEEV24112233'],
  ['VH-1007', 'RJ 14 NP 8890', 'Ashok Leyland', 'Dost+', 2019, 'Pickup', 1.5, 'CNG', 'Inactive', 231000, null, '2026-11-30', '2026-12-20', 'MB1DOSTP19889012'],
  ['VH-1008', 'MH 04 QR 2468', 'Eicher', 'Pro 2049', 2023, 'Box Truck', 5, 'Diesel', 'Active', 36550, 'DR-203', '2027-05-18', '2028-05-18', 'MC2PRO2049P246813']);

const routes = table('id name origin destination distanceKm estHours stops tollCost active',
  ['RT-301', 'Pune → Mumbai Express', 'Pune, MH', 'Mumbai, MH', 150, 3.5, ['Lonavala', 'Panvel'], 640, true],
  ['RT-302', 'Mumbai → Ahmedabad', 'Mumbai, MH', 'Ahmedabad, GJ', 525, 10, ['Vapi', 'Surat', 'Vadodara'], 1850, true],
  ['RT-303', 'Bengaluru → Chennai', 'Bengaluru, KA', 'Chennai, TN', 346, 6.5, ['Hosur', 'Vellore'], 1120, true],
  ['RT-304', 'Delhi → Jaipur', 'New Delhi, DL', 'Jaipur, RJ', 281, 5, ['Gurugram', 'Neemrana', 'Kotputli'], 980, true],
  ['RT-305', 'Pune → Hyderabad', 'Pune, MH', 'Hyderabad, TS', 560, 11, ['Solapur', 'Zaheerabad'], 1690, false]);

const trips = table('id routeId vehicleId driverId customer cargo weightTons startAt endAt status freight progress',
  ['TR-5001', 'RT-301', 'VH-1001', 'DR-201', 'Reliance Retail', 'FMCG goods', 18, '2026-12-16', '2026-12-16', 'In Transit', 28500, 62],
  ['TR-5002', 'RT-302', 'VH-1002', 'DR-202', 'Amul Dairy', 'Packaged dairy', 8, '2026-12-15', '2026-12-16', 'Delayed', 54000, 48],
  ['TR-5003', 'RT-303', 'VH-1004', 'DR-204', 'Tata Steel', 'Steel coils', 26, '2026-12-16', '2026-12-17', 'In Transit', 72000, 30],
  ['TR-5004', 'RT-304', 'VH-1008', 'DR-203', 'Flipkart', 'E-commerce parcels', 4, '2026-12-18', '2026-12-18', 'Scheduled', 21000, 0],
  ['TR-4998', 'RT-301', 'VH-1006', 'DR-206', 'BigBasket', 'Groceries', 0.9, '2026-12-14', '2026-12-14', 'Delivered', 6500, 100],
  ['TR-4995', 'RT-302', 'VH-1001', 'DR-201', 'Asian Paints', 'Paint drums', 20, '2026-12-11', '2026-12-12', 'Delivered', 51000, 100],
  ['TR-4990', 'RT-303', 'VH-1004', 'DR-204', 'Hindustan Unilever', 'Home care', 22, '2026-12-09', '2026-12-10', 'Delivered', 66000, 100],
  ['TR-4987', 'RT-304', 'VH-1005', 'DR-205', 'Indian Oil', 'Lubricants', 15, '2026-12-08', '2026-12-08', 'Cancelled', 0, 0],
  ['TR-4982', 'RT-301', 'VH-1002', 'DR-202', 'Reliance Retail', 'Apparel', 6, '2026-12-05', '2026-12-05', 'Delivered', 19500, 100],
).map((t) => ({ ...t, startAt: `${t.startAt}T06:00`, endAt: `${t.endAt}T23:00`, deliveredAt: t.status === 'Delivered' ? `${t.endAt}T18:00` : null }));

const dispatches = table('id tripId vehicleId driverId scheduledAt priority status notes',
  ['DS-801', 'TR-5001', 'VH-1001', 'DR-201', '2026-12-16T06:00', 'High', 'Dispatched', 'Dock 4 pickup'],
  ['DS-802', 'TR-5002', 'VH-1002', 'DR-202', '2026-12-15T22:00', 'Urgent', 'Dispatched', 'Reefer temp 4°C'],
  ['DS-803', 'TR-5003', 'VH-1004', 'DR-204', '2026-12-16T05:30', 'Normal', 'Dispatched', null],
  ['DS-804', 'TR-5004', 'VH-1008', 'DR-203', '2026-12-18T07:00', 'Normal', 'Assigned', 'Collect e-way bill'],
  ['DS-805', null, null, null, '2026-12-19T09:00', 'Low', 'Pending', 'Awaiting vehicle allocation – Mumbai to Surat']);

const fuel = table('id vehicleId driverId date liters pricePerLiter odometerKm station paymentMode',
  ['FL-9001', 'VH-1001', 'DR-201', '2026-12-15', 210, 90.2, 84010, 'IOCL Hadapsar', 'Fuel Card'],
  ['FL-9002', 'VH-1002', 'DR-202', '2026-12-15', 140, 90.5, 121300, 'HPCL Talegaon', 'Fuel Card'],
  ['FL-9003', 'VH-1004', 'DR-204', '2026-12-14', 260, 88.9, 198100, 'BPCL Hosur', 'UPI'],
  ['FL-9004', 'VH-1008', 'DR-203', '2026-12-13', 85, 90.1, 36400, 'Shell Thane', 'Cash'],
  ['FL-9005', 'VH-1001', 'DR-201', '2026-12-11', 205, 90.0, 83350, 'IOCL Vapi', 'Fuel Card'],
  ['FL-9006', 'VH-1005', 'DR-205', '2026-12-07', 180, 89.6, 72200, 'IOCL Dwarka', 'Fuel Card']);

const maintenance = table('id vehicleId type description scheduledDate completedDate vendor cost status odometerKm blocked',
  ['MN-601', 'VH-1003', 'Engine Overhaul', 'Replace piston rings and gaskets', '2026-12-14', null, 'Eicher Service, Ahmedabad', 48000, 'In Progress', 40120, true],
  ['MN-602', 'VH-1002', 'Oil Change', 'Engine oil + filter replacement', '2026-12-20', null, 'QuickLube Pune', 6500, 'Scheduled', 121530, false],
  ['MN-603', 'VH-1004', 'Tyre Replacement', 'Replace 4 rear tyres', '2026-12-10', null, 'MRF Tyres Bengaluru', 88000, 'Scheduled', 198400, false],
  ['MN-604', 'VH-1001', 'Brake Service', 'Brake pad and drum inspection', '2026-12-02', '2026-12-02', 'Tata Motors Service', 12400, 'Completed', 82000, false],
  ['MN-605', 'VH-1006', 'Battery Check', 'EV battery health diagnostics', '2026-12-28', null, 'Tata EV Care', 2500, 'Scheduled', 15800, false]);

const expenses = table('id category description amount date vehicleId tripId paidBy status',
  ['EX-701', 'Toll', 'Mumbai–Pune expressway toll', 640, '2026-12-16', 'VH-1001', 'TR-5001', 'Rajesh Kumar', 'Approved'],
  ['EX-702', 'Driver Allowance', 'Night halt allowance', 1200, '2026-12-15', 'VH-1002', 'TR-5002', 'Suresh Patil', 'Pending'],
  ['EX-703', 'Repairs', 'Puncture repair', 450, '2026-12-14', 'VH-1004', null, 'Mohammed Irfan', 'Approved'],
  ['EX-704', 'Office', 'Stationery and printing', 3200, '2026-12-12', null, null, 'Admin', 'Approved'],
  ['EX-705', 'Parking', 'Overnight parking – Surat', 300, '2026-12-11', 'VH-1001', 'TR-4995', 'Rajesh Kumar', 'Rejected'],
  ['EX-706', 'Loading/Unloading', 'Labour charges at warehouse', 2500, '2026-12-10', 'VH-1004', 'TR-4990', 'Mohammed Irfan', 'Approved']);

const invoices = table('id customer customerEmail tripId issueDate dueDate items sent',
  ['INV-2026-118', 'Reliance Retail', 'ap@relianceretail.com', 'TR-4982', '2026-12-06', '2026-12-21', [['Freight – Pune → Mumbai (TR-4982)', 1, 19500], ['Loading charges', 1, 1500]], true],
  ['INV-2026-117', 'Hindustan Unilever', 'payables@hul.co.in', 'TR-4990', '2026-12-10', '2026-12-25', [['Freight – Bengaluru → Chennai (TR-4990)', 1, 66000]], true],
  ['INV-2026-116', 'Asian Paints', 'finance@asianpaints.com', 'TR-4995', '2026-12-12', '2026-12-27', [['Freight – Mumbai → Ahmedabad (TR-4995)', 1, 51000], ['Detention charges', 2, 1500]], true],
  ['INV-2026-115', 'BigBasket', 'accounts@bigbasket.com', 'TR-4998', '2026-12-14', '2026-12-29', [['Freight – Pune → Mumbai (TR-4998)', 1, 6500]], false],
  ['INV-2026-109', 'Amul Dairy', 'ap@amul.coop', null, '2026-11-15', '2026-11-30', [['Monthly contract – November', 1, 145000]], true],
  // Not in the admin panel's list, but its refunded payment PAY-4397 points here.
  ['INV-2026-104', 'Flipkart', 'ap@flipkart.example', null, '2026-11-20', '2026-12-31', [['Freight', 1, 3750]], true]);

const payments = table('id invoiceId amount date method reference status',
  ['PAY-4401', 'INV-2026-117', 73920, '2026-12-15', 'NEFT', 'HDFC00098812', 'Completed'],
  ['PAY-4400', 'INV-2026-116', 30000, '2026-12-14', 'RTGS', 'ICIC00456123', 'Completed'],
  ['PAY-4399', 'INV-2026-118', 23520, '2026-12-16', 'UPI', 'UPI3344556677', 'Pending'],
  ['PAY-4398', 'INV-2026-109', 162400, '2026-12-01', 'Cheque', 'CHQ 004512', 'Failed'],
  ['PAY-4397', 'INV-2026-104', 4200, '2026-11-28', 'NEFT', 'AXIS00771234', 'Refunded']);

const users = table('name email phone role status designation',
  ['Anita Desai', 'anita@fleetflow.in', '+91 98200 00001', 'Super Admin', 'Active', 'Operations Head'],
  ['Rohit Verma', 'rohit@fleetflow.in', '+91 98200 00002', 'Fleet Manager', 'Active', null],
  ['Priya Nair', 'priya@fleetflow.in', '+91 98200 00003', 'Dispatcher', 'Active', null],
  ['Sanjay Gupta', 'sanjay@fleetflow.in', '+91 98200 00004', 'Accountant', 'Active', null],
  ['Neha Kulkarni', 'neha@fleetflow.in', '+91 98200 00005', 'Viewer', 'Active', null]);

const company = {
  name: 'FleetFlow Logistics Pvt. Ltd.', brand: 'FleetFlow', gstin: '27AABCF1234M1Z2', pan: 'AABCF1234M', cin: 'U60231PN2018PTC123456', type: 'Transport & Logistics',
  email: 'ops@fleetflow.in', phone: '+91 20 4000 1234', website: 'https://fleetflow.in', support: '+91 1800 123 4567',
  address: 'Office 501, Business Bay, Baner Road\nPune, Maharashtra 411045', bank: 'HDFC Bank', account: '50200012345678', ifsc: 'HDFC0001234', upi: 'fleetflow@hdfcbank',
};

/** Returns false, changing nothing, if the database already has data. */
export const seed = () => tx(async (c) => {
  const used = await c.query('SELECT 1 FROM users UNION ALL SELECT 1 FROM vehicles UNION ALL SELECT 1 FROM drivers LIMIT 1');
  if (used.rowCount) return false;

  const passwordHash = await bcrypt.hash(config.seedPassword, 12);
  const roleIds = Object.fromEntries((await c.query('SELECT name, id FROM roles')).rows.map((r) => [r.name, r.id]));
  for (const { role, ...u } of users) await insert(c, 'users', { ...u, roleId: roleIds[role], passwordHash });

  for (const { trips: total, ...d } of drivers) {
    const delivered = trips.filter((t) => t.driverId === d.id && t.status === 'Delivered').length;
    await insert(c, 'drivers', { ...d, priorTrips: total - delivered });
  }
  for (const [name, data] of Object.entries({ vehicles, routes, trips, dispatches, fuel_records: fuel, maintenance, expenses })) {
    for (const row of data) await insert(c, name, row);
  }
  for (const { items, sent, ...inv } of invoices) {
    await insert(c, 'invoices', { ...inv, taxPct: 12, sentAt: sent ? `${inv.issueDate}T10:00` : null });
    for (const [position, [description, qty, rate]] of items.entries()) await insert(c, 'invoice_items', { invoiceId: inv.id, position, description, qty, rate });
  }
  for (const p of payments) await insert(c, 'payments', p);
  await c.query(`UPDATE settings SET value = $1 WHERE key = 'company'`, [JSON.stringify(company)]);

  // Continue numbering after the demo rows.
  const last = { vehicle: 1008, driver: 207, route: 305, trip: 5004, dispatch: 805, fuel: 9006, maintenance: 605, expense: 706, invoice: 118, payment: 4401 };
  for (const [name, n] of Object.entries(last)) await c.query('SELECT setval($1, $2)', [`${name}_seq`, n]);
  return true;
});

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (config.production && !config.demoData) throw new Error('Demo data is not for production. Use: npm run create-admin, or set DEMO_DATA=true for a demo deployment');
    console.log((await seed())
      ? `Demo data loaded. Sign in as anita@fleetflow.in with the SEED_PASSWORD from .env`
      : 'The database already has data, nothing was changed');
    if (await seedApp()) console.log('Mobile app demo data loaded. Log in with OTP 1234 as 9876543210 (customer) or 9820011223 (driver)');
  } catch (e) {
    console.error('Seeding failed:', e.detail ?? e.message);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
