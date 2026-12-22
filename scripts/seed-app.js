// Demo data for the LogiX mobile app: customers, parcel shipments and a driver's delivery history.
// Only runs while there are no customers. Sign in to the app with OTP 1234 as
//   customer 98765 43210 (Arjun Mehta)   or   driver 98200 11223 (Rajesh Kumar, DR-201).
import { pathToFileURL } from 'node:url';
import { config } from '../src/config.js';
import { insert, pool, tx } from '../src/db.js';
import { distanceKm, quote } from '../src/lib/pricing.js';
import { FLOW, NOTE } from '../src/lib/shipment-logic.js';

const hoursAgo = (h) => new Date(Date.now() - h * 3600_000);
const ARJUN = { name: 'Arjun Mehta', phone: '9876543210', email: 'arjun@mehtatraders.in', company: 'Mehta Traders', rating: 4.9 };
const KAVYA = { name: 'Kavya Iyer', phone: '9123456780', email: 'kavya.iyer@gmail.com', company: null, rating: 4.7 };
const RAHUL = { name: 'Rahul Sinha', phone: '9988776655', email: null, company: 'Sinha Electronics', rating: 4.8 };

const WAREHOUSE = { name: 'Mehta Traders', phone: '9876543210', address: 'Plot 14, MIDC Industrial Area', city: 'Pune' };
const OFFICE = { name: 'Arjun Mehta', phone: '9876543210', address: '5th Floor, Baner Business Park', city: 'Pune' };
const SHOP = { name: 'Mehta Retail', phone: '9822001122', address: 'Shop 3, FC Road', city: 'Pune' };
const at = (name, phone, address, city = 'Pune') => ({ name, phone, address, city });

// [id, customer, from, to, package, kg, vehicle, express, payment, status, driver, hours ago, rating]
const SHIPMENTS = [
  ['LGX240581', ARJUN, WAREHOUSE, at('Neha Sharma', '9811122233', '22 Hill Road, Bandra West', 'Mumbai'), 'Electronics', 4, 'Mini Truck', true, 'UPI', 'In Transit', 'DR-202', 5],
  ['LGX240577', ARJUN, SHOP, at('Karan Joshi', '9890011122', 'Flat 9B, Kothrud'), 'Documents', 1, 'Bike', false, 'Wallet', 'Out for Delivery', 'DR-203', 3],
  ['LGX240562', ARJUN, WAREHOUSE, at('Sai Hardware', '9765432100', 'Market Yard, Station Road', 'Nashik'), 'Parcel', 120, 'Mini Truck', false, 'Card', 'Pending', null, 1],
  ['LGX240540', ARJUN, OFFICE, at('Priya Nair', '9845012345', '7 MG Road', 'Bengaluru'), 'Fragile', 6, 'Mini Truck', false, 'UPI', 'Delivered', 'DR-201', 52, 5],
  ['LGX240511', ARJUN, WAREHOUSE, at('Om Furnishings', '9922334455', 'Sector 17, Vashi', 'Navi Mumbai'), 'Furniture', 850, 'Truck', false, 'Cash', 'Delivered', 'DR-201', 120],
  ['LGX240498', ARJUN, SHOP, at('Anil Desai', '9876001234', 'Lane 5, Camp'), 'Food', 3, 'Bike', true, 'Wallet', 'Cancelled', null, 160],
  // Requests waiting for a driver: the demo driver sees these under Jobs.
  [null, KAVYA, at('Kavya Iyer', '9123456780', 'Hinjewadi Phase 1'), at('Rohan Iyer', '9000011111', 'Wakad'), 'Parcel', 2, 'Bike', false, 'UPI', 'Pending', null, 0.4],
  [null, RAHUL, at('Sinha Electronics', '9988776655', 'Viman Nagar'), at('Tech Hub', '9000022222', 'Kharadi'), 'Documents', 1, 'Bike', true, 'Cash', 'Pending', null, 0.3],
  [null, KAVYA, at('Kavya Iyer', '9123456780', 'Hadapsar'), at('Magarpatta Foods', '9000033333', 'Magarpatta City'), 'Food', 5, 'Bike', false, 'UPI', 'Pending', null, 0.2],
  [null, RAHUL, at('Sinha Electronics', '9988776655', 'Aundh'), at('Pooja Kale', '9000044444', 'Pimple Saudagar'), 'Electronics', 9, 'Bike', false, 'Card', 'Pending', null, 0.1],
  // Rajesh Kumar's (DR-201) deliveries this week, for the earnings screen.
  ...[2, 5, 20, 26, 45, 50, 70, 75, 98, 120, 140].map((h, i) => [
    null, i % 2 ? KAVYA : RAHUL, at('Pickup point', '9000055555', ['Baner', 'Kothrud', 'Wakad', 'Camp', 'Katraj', 'Pimpri'][i % 6]),
    at('Receiver', '9000066666', ['Aundh', 'Deccan', 'Hinjewadi', 'Koregaon Park', 'Swargate', 'Chinchwad'][i % 6]),
    ['Parcel', 'Documents', 'Food'][i % 3], 1 + (i % 6), 'Bike', i % 4 === 0, 'UPI', 'Delivered', 'DR-201', h, 4 + (i % 2),
  ]),
];

/** Returns false, changing nothing, if there are customers already. */
export const seedApp = () => tx(async (c) => {
  if ((await c.query('SELECT 1 FROM customers LIMIT 1')).rowCount) return false;
  const drivers = new Set((await c.query('SELECT id FROM drivers')).rows.map((r) => r.id));
  const driverId = (id) => (id && drivers.has(id) ? id : null);

  const ids = {};
  for (const cu of [ARJUN, KAVYA, RAHUL]) ids[cu.phone] = (await insert(c, 'customers', { ...cu, createdAt: hoursAgo(24 * 60) })).id;
  const arjun = ids[ARJUN.phone];
  for (const [label, a] of [['Warehouse', WAREHOUSE], ['Office', OFFICE], ['Shop', SHOP]]) await insert(c, 'customer_addresses', { customerId: arjun, label, ...a });

  const bank = { 'DR-201': ['HDFC Bank ••••4821', 'Pune'], 'DR-203': ['ICICI Bank ••••1190', 'Thane'], 'DR-206': ['SBI ••••5512', 'Chennai'] };
  for (const [id, [account, city]] of Object.entries(bank)) await c.query('UPDATE drivers SET bank_account = $2, city = $3 WHERE id = $1', [id, account, city]);

  let walletSpent = 0;
  const notes = [];
  for (const [id, cu, from, to, packageType, weight, vehicle, express, payment, status, drv, hrs, rating] of SHIPMENTS) {
    const distance = distanceKm(from.city, to.city);
    const q = quote({ vehicle, weight, distance, express, insurance: false });
    const assigned = status === 'Pending' || status === 'Cancelled' ? null : driverId(drv);
    if (!assigned && !['Pending', 'Cancelled'].includes(status)) continue; // the fleet demo data is missing this driver
    const created = hoursAgo(hrs);
    const steps = status === 'Cancelled' ? ['Pending'] : FLOW.slice(0, FLOW.indexOf(status) + 1);
    const stepTime = (i) => new Date(created.getTime() + i * Math.min(1.5, hrs / 6) * 3600_000);
    const s = await insert(c, 'shipments', {
      ...(id && { id }), customerId: ids[cu.phone], pickup: JSON.stringify(from), dropoff: JSON.stringify(to), packageType, weightKg: weight,
      vehicleType: vehicle, express, distanceKm: distance, price: q.total, paymentMethod: payment, driverPay: q.driverPay,
      status, driverId: assigned, acceptedAt: assigned && stepTime(0.5), deliveredAt: status === 'Delivered' ? stepTime(steps.length - 1) : null,
      eta: status === 'Delivered' ? 'Delivered' : status === 'Cancelled' ? '—' : status === 'Out for Delivery' ? 'In 20 min' : q.eta,
      deliveryOtp: '1234', rating: status === 'Delivered' ? rating ?? null : null,
      cancelReason: status === 'Cancelled' ? 'Cancelled by customer' : null, createdAt: created,
    });
    for (const [i, step] of steps.entries()) await c.query('INSERT INTO shipment_events (shipment_id, status, note, created_at) VALUES ($1,$2,$3,$4)', [s.id, step, NOTE[step], stepTime(i)]);
    if (status === 'Cancelled') await c.query('INSERT INTO shipment_events (shipment_id, status, note, created_at) VALUES ($1,$2,$3,$4)', [s.id, 'Cancelled', 'Cancelled by customer', stepTime(0.3)]);

    if (cu === ARJUN && payment === 'Wallet') {
      await insert(c, 'wallet_transactions', { customerId: arjun, amount: -q.total, kind: 'Payment', shipmentId: s.id, note: `Shipment · ${s.id}`, createdAt: created });
      if (status === 'Cancelled') await insert(c, 'wallet_transactions', { customerId: arjun, amount: q.total, kind: 'Refund', shipmentId: s.id, note: `Refund · ${s.id}`, createdAt: stepTime(0.3) });
      else walletSpent += q.total;
    }
    if (cu === ARJUN && status !== 'Pending') notes.push([s.id, status, to.name, stepTime(steps.length - 1)]);
  }

  // Arjun topped up once, which leaves ₹2,450 after his wallet payments.
  await insert(c, 'wallet_transactions', { customerId: arjun, amount: 2450 + walletSpent, kind: 'Top-up', note: 'Added via UPI', createdAt: hoursAgo(24 * 9) });
  await c.query('UPDATE customers SET wallet = 2450 WHERE id = $1', [arjun]);

  const icon = { 'In Transit': 'bus-outline', 'Out for Delivery': 'bicycle-outline', Delivered: 'checkmark-circle-outline', Cancelled: 'close-circle-outline' };
  for (const [sid, status, receiver, time] of notes) {
    const body = status === 'Delivered' ? `${sid} was delivered to ${receiver}.` : status === 'Cancelled' ? `${sid} was cancelled.` : `${sid} is now "${status}".`;
    await c.query('INSERT INTO app_notifications (customer_id, title, body, icon, shipment_id, read, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [arjun, status, body, icon[status], sid, status === 'Delivered' || status === 'Cancelled', time]);
  }
  await c.query(`INSERT INTO app_notifications (customer_id, title, body, icon, read, created_at)
    VALUES ($1, '20% off Express', 'Use code FAST20 on your next express booking.', 'pricetag-outline', true, $2)`, [arjun, hoursAgo(20)]);

  if (driverId('DR-203')) {
    for (const [sender, body, h] of [['customer', 'Please call before you reach.', 0.6], ['driver', 'Sure, I will call 5 minutes before.', 0.55]]) {
      await c.query('INSERT INTO shipment_messages (shipment_id, sender, body, created_at) VALUES ($1,$2,$3,$4)', ['LGX240577', sender, body, hoursAgo(h)]);
    }
  }
  if (driverId('DR-201')) await insert(c, 'driver_payouts', { driverId: 'DR-201', amount: 1500, status: 'Paid', createdAt: hoursAgo(24 * 8) });
  return true;
});

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (config.production && !config.demoData) throw new Error('Demo data is not for production. Set DEMO_DATA=true for a demo deployment');
    console.log((await seedApp()) ? 'Mobile app demo data loaded. Log in with OTP 1234 as 9876543210 (customer) or 9820011223 (driver)' : 'There are customers already, nothing was changed');
  } catch (e) {
    console.error('Seeding failed:', e.detail ?? e.message);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
