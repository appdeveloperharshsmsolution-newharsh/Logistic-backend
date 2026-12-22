// Needs an empty-able database whose name ends in _test:
//   TEST_DATABASE_URL=postgresql://postgres:PASSWORD@localhost:5432/fleetflow_test npm test
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const url = process.env.TEST_DATABASE_URL;
if (!url || !new URL(url).pathname.endsWith('_test')) throw new Error('Set TEST_DATABASE_URL to a database whose name ends in _test (it gets wiped)');
const uploads = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetflow-'));
Object.assign(process.env, { DATABASE_URL: url, NODE_ENV: 'test', UPLOAD_DIR: uploads, SMTP_URL: '', SEED_PASSWORD: 'Fleet@12345', FRONTEND_URL: 'http://localhost:3000' });

const { pool } = await import('../src/db.js');
const { migrate } = await import('../scripts/migrate.js');
const { seed } = await import('../scripts/seed.js');
const { app } = await import('../src/app.js');
const { runChecks } = await import('../src/jobs.js');

let server, base, admin, dispatcher, accountant;
const mails = [];
const log = console.log;

async function call(token, method, url_, body) {
  const form = body instanceof FormData;
  const res = await fetch(base + url_, {
    method, headers: { ...(token && { authorization: `Bearer ${token}` }), ...(body && !form && { 'content-type': 'application/json' }) },
    body: form ? body : body && JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text && res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text };
}
const ok = async (...a) => {
  const r = await call(...a);
  assert.ok(r.status < 300, `${a[1]} ${a[2]} → ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
};
const fails = async (status, ...a) => {
  const r = await call(...a);
  assert.equal(r.status, status, `${a[1]} ${a[2]} → ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
};
const login = async (email, password = 'Fleet@12345') => (await ok(null, 'POST', '/auth/login', { email, password })).token;
const until = async (fn) => { for (let i = 0; i < 100; i++) { const v = fn(); if (v) return v; await new Promise((r) => setTimeout(r, 20)); } throw new Error('timed out'); };
const day = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);

before(async () => {
  console.log = (...a) => (String(a[0]).includes('[email not sent') ? mails.push(a[0]) : undefined);
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  await migrate();
  await seed();
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}/api`;
  admin = await login('anita@fleetflow.in');
  dispatcher = await login('priya@fleetflow.in');
  accountant = await login('sanjay@fleetflow.in');
});
after(async () => {
  console.log = log;
  server.closeAllConnections();
  server.close();
  await pool.end();
  fs.rmSync(uploads, { recursive: true, force: true });
});

test('signing in and permissions', async () => {
  await fails(401, null, 'GET', '/vehicles');
  await fails(401, 'nonsense', 'GET', '/vehicles');
  await fails(401, null, 'POST', '/auth/login', { email: 'anita@fleetflow.in', password: 'wrong' });
  await ok(admin, 'PATCH', '/users/US-5', { status: 'Inactive' });
  await fails(403, null, 'POST', '/auth/login', { email: 'neha@fleetflow.in', password: 'Fleet@12345' }); // inactive
  await ok(dispatcher, 'GET', '/vehicles');
  await fails(403, dispatcher, 'POST', '/vehicles', {});
  await fails(403, dispatcher, 'GET', '/invoices');
  await fails(403, accountant, 'GET', '/trips');
  await fails(403, dispatcher, 'GET', '/users');

  const res = await fetch(`${base}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'ANITA@fleetflow.in', password: 'Fleet@12345', remember: 'on' }) });
  const cookie = res.headers.get('set-cookie');
  assert.match(cookie, /HttpOnly/);
  const me = await (await fetch(`${base}/auth/me`, { headers: { cookie: cookie.split(';')[0] } })).json();
  assert.equal(me.role, 'Super Admin');
  assert.equal(me.passwordHash, undefined);
  assert.equal((await ok(admin, 'GET', '/auth/sessions')).data.length, 2);
  await ok(admin, 'DELETE', '/auth/sessions');
  assert.equal((await ok(admin, 'GET', '/auth/sessions')).data.length, 1);
});

test('every list and detail endpoint answers', async () => {
  for (const [p, n] of Object.entries({ vehicles: 8, drivers: 7, routes: 5, trips: 9, dispatch: 5, fuel: 6, maintenance: 5, expenses: 6, invoices: 6, payments: 5, users: 5, roles: 5 })) {
    const { data } = await ok(admin, 'GET', `/${p}`);
    assert.equal(data.length, n, p);
    assert.equal((await ok(admin, 'GET', `/${p}/${data[0].id}`)).id, data[0].id);
    await fails(404, admin, 'GET', `/${p}/NOPE`);
  }
  for (const p of ['/dashboard', '/reports/overview', '/reports/vehicles', '/reports/drivers', '/reports/trips', '/reports/financial?period=30d', '/reports/overview?from=2026-01-15&to=2026-03-10', '/tracking/live', '/notifications', '/settings/company', '/settings/general', '/health']) await ok(admin, 'GET', p);
  await fails(400, admin, 'GET', '/reports/overview?period=99y');
  await fails(404, admin, 'GET', '/settings/constructor');
});

test('search, filter, sort and paging', async () => {
  assert.equal((await ok(admin, 'GET', '/vehicles?search=tata')).total, 2);
  assert.equal((await ok(admin, 'GET', '/vehicles?search=%25')).total, 0); // % is not a wildcard
  assert.equal((await ok(admin, 'GET', '/trips?status=Delivered,Cancelled')).total, 5);
  assert.equal((await ok(admin, 'GET', '/routes?active=false')).total, 1);
  assert.equal((await ok(admin, 'GET', '/maintenance?vehicleId=VH-1003')).total, 1);
  const p = await ok(admin, 'GET', '/vehicles?sort=-odometerKm&limit=2&page=2');
  assert.deepEqual([p.data.length, p.total], [2, 8]);
  await ok(admin, 'GET', '/users?sort=-lastLogin');
  await fails(400, admin, 'GET', '/vehicles?sort=id;drop');
  await fails(400, admin, 'GET', '/vehicles?limit=9999');
});

const vehicle = { registration: 'mh 12 zz 0001', type: 'Container', make: 'Tata', model: 'LPT', year: '2024', vin: '', capacityTons: '10.5', fuelType: 'Diesel', odometerKm: '100', status: 'Active', driverId: '', insuranceExpiry: day(300), fitnessExpiry: '', notes: '', rc: {} };
const driver = { name: 'Test Driver', phone: '123', email: '', licenseNo: 'XX1', licenseExpiry: day(900), status: 'Available', vehicleId: '' };

test('vehicles and drivers stay linked one to one', async () => {
  const v = await ok(admin, 'POST', '/vehicles', vehicle);
  assert.equal(v.id, 'VH-1009');
  assert.equal(v.registration, 'MH 12 ZZ 0001');
  assert.equal(v.capacityTons, 10.5);
  assert.match((await fails(409, admin, 'POST', '/vehicles', vehicle)).error, /already in use/);
  assert.ok((await fails(400, admin, 'POST', '/vehicles', { ...vehicle, year: 'abc' })).fields.year);
  assert.ok((await fails(400, admin, 'PUT', `/vehicles/${v.id}`, { year: '' })).fields.year);

  const d = await ok(admin, 'POST', '/drivers', { ...driver, vehicleId: v.id });
  assert.equal(d.vehicleId, v.id);
  await ok(admin, 'PUT', '/vehicles/VH-1005', { driverId: d.id });
  assert.equal((await ok(admin, 'GET', `/vehicles/${v.id}`)).driverId, null);
  assert.equal((await ok(admin, 'PUT', `/drivers/${d.id}`, { vehicleId: '' })).vehicleId, null);
  await fails(400, admin, 'PUT', `/drivers/${d.id}`, { vehicleId: 'VH-0' });
  const upd = await ok(admin, 'PUT', `/vehicles/${v.id}`, { status: 'Idle' });
  assert.equal(upd.make, 'Tata'); // missing fields are left alone
  await fails(409, admin, 'DELETE', '/vehicles/VH-1001'); // has trips
  assert.equal((await ok(admin, 'GET', '/drivers/DR-201')).tripsCompleted, 642);
});

test('routes accept the stop_N form fields', async () => {
  const r = await ok(admin, 'POST', '/routes', { name: 'A to B', origin: 'A', destination: 'B', distanceKm: '100', estHours: '2.5', tollCost: '', active: 'on', stop_0: 'X', stop_1: '', stop_2: 'Y' });
  assert.deepEqual(r.stops, ['X', 'Y']);
  assert.equal((await ok(admin, 'PUT', `/routes/${r.id}`, { active: 'off' })).active, false);
});

test('a trip from booking to delivery', async () => {
  const v = await ok(admin, 'POST', '/vehicles', { ...vehicle, registration: 'TRIP 1' });
  const d = await ok(admin, 'POST', '/drivers', { ...driver, licenseNo: 'TRIP1' });
  const form = { customer: 'Acme', contact: '', cargo: 'Boxes', weightTons: '5', ewayBill: '', freight: '10000', routeId: 'RT-301', start: `${day(40)}T06:00`, end: `${day(40)}T12:00`, vehicleId: v.id, driverId: d.id, notes: '' };
  await fails(400, dispatcher, 'POST', '/trips', { ...form, weightTons: '50' });
  await fails(400, dispatcher, 'POST', '/trips', { ...form, end: `${day(39)}T12:00` });
  await fails(409, dispatcher, 'POST', '/trips', { ...form, routeId: 'RT-305' }); // inactive
  await fails(409, dispatcher, 'POST', '/trips', { ...form, driverId: 'DR-207' }); // suspended
  await fails(409, dispatcher, 'POST', '/trips', { ...form, driverId: 'DR-205' }); // licence runs out first

  // Two people booking the same truck at the same moment: one wins.
  const both = await Promise.all([1, 2].map(() => call(dispatcher, 'POST', '/trips', form)));
  assert.deepEqual(both.map((r) => r.status).sort(), [201, 409]);
  const trip = both.find((r) => r.status === 201).body;
  assert.equal(trip.startAt, new Date(`${day(40)}T06:00+05:30`).toISOString()); // form time is company time
  assert.equal(trip.startDate, day(40));

  const ds = await ok(dispatcher, 'POST', '/dispatch', { tripId: trip.id, scheduledAt: `${day(40)}T05:00`, priority: 'High', vehicleId: '', driverId: '' });
  assert.deepEqual([ds.status, ds.vehicleId], ['Assigned', v.id]);
  await ok(dispatcher, 'PATCH', `/dispatch/${ds.id}/status`, { status: 'Dispatched' });
  assert.equal((await ok(admin, 'GET', `/trips/${trip.id}`)).status, 'In Transit');
  assert.equal((await ok(admin, 'GET', `/drivers/${d.id}`)).status, 'On Trip');
  await fails(409, dispatcher, 'PATCH', `/dispatch/${ds.id}/status`, { status: 'Completed' });
  await fails(409, dispatcher, 'PUT', `/trips/${trip.id}`, { vehicleId: 'VH-1005' });
  await ok(dispatcher, 'PUT', `/trips/${trip.id}`, { ...form, notes: 'Call first' }); // same start time is fine

  await ok(dispatcher, 'POST', '/tracking/positions', { vehicleId: v.id, lat: 18.7, lng: 73.4, speedKmh: 52, progress: 40 });
  const live = (await ok(admin, 'GET', '/tracking/live')).live.find((t) => t.id === trip.id);
  assert.deepEqual([live.lat, live.progress, live.remainingKm], [18.7, 40, 90]);

  await ok(dispatcher, 'PATCH', `/trips/${trip.id}/status`, { status: 'Delivered' });
  const done = await ok(admin, 'GET', `/drivers/${d.id}`);
  assert.deepEqual([done.status, done.tripsCompleted], ['Available', 1]);
  assert.equal((await ok(admin, 'GET', `/dispatch/${ds.id}`)).status, 'Completed');
  await fails(409, dispatcher, 'PATCH', `/trips/${trip.id}/status`, { status: 'In Transit' });
});

test('fuel updates the odometer', async () => {
  const f = { vehicleId: 'VH-1005', driverId: 'DR-205', date: day(0), odometerKm: '73000', liters: '10.5', pricePerLiter: '90', station: 'IOCL', paymentMode: 'UPI' };
  assert.equal((await ok(admin, 'POST', '/fuel', f)).amount, 945);
  assert.equal((await ok(admin, 'GET', '/vehicles/VH-1005')).odometerKm, 73000);
  await fails(400, admin, 'POST', '/fuel', { ...f, vehicleId: 'VH-1006' }); // electric
});

test('maintenance takes the vehicle off the road and repeats', async () => {
  const v = await ok(admin, 'POST', '/vehicles', { ...vehicle, registration: 'MNT 1' });
  const m = await ok(admin, 'POST', '/maintenance', { vehicleId: v.id, type: 'Oil Change', description: 'Oil', scheduledDate: day(-3), vendor: 'V', cost: '', repeat: 'Monthly', remindDays: '3', blockVehicle: 'on' });
  assert.equal(m.status, 'Overdue');
  await ok(admin, 'PATCH', `/maintenance/${m.id}/status`, { status: 'In Progress' });
  assert.equal((await ok(admin, 'GET', `/vehicles/${v.id}`)).status, 'In Maintenance');
  assert.equal((await ok(admin, 'PATCH', `/maintenance/${m.id}/status`, { status: 'Completed', cost: 900 })).cost, 900);
  assert.equal((await ok(admin, 'GET', `/vehicles/${v.id}`)).status, 'Active');
  assert.equal((await ok(admin, 'GET', `/maintenance?vehicleId=${v.id}`)).total, 2); // next month's is booked
  await fails(409, admin, 'PATCH', '/maintenance/MN-603/status', { status: 'In Progress' }); // out on a trip
});

test('invoice totals, sending and payments', async () => {
  const seeded = Object.fromEntries((await ok(admin, 'GET', '/invoices')).data.map((i) => [i.id, i.status]));
  assert.equal(seeded['INV-2026-117'], 'Paid');
  assert.equal(seeded['INV-2026-116'], 'Partially Paid');
  assert.equal(seeded['INV-2026-115'], 'Draft');
  assert.equal(seeded['INV-2026-109'], 'Overdue');

  const form = { customer: 'Acme', customerEmail: 'a@acme.test', tripId: '', issueDate: day(0), dueDate: day(15), items: JSON.stringify([{ description: 'Freight', qty: 2, rate: 500 }]), discount: '100', taxPct: '12' };
  await fails(400, accountant, 'POST', '/invoices', { ...form, discount: '5000' });
  await fails(400, accountant, 'POST', '/invoices', { ...form, dueDate: day(-5) });
  await fails(400, accountant, 'POST', '/invoices', { ...form, items: '[]' });
  const inv = await ok(accountant, 'POST', '/invoices', form);
  assert.deepEqual([inv.subtotal, inv.tax, inv.total, inv.status], [1000, 108, 1008, 'Draft']);
  await fails(409, accountant, 'POST', '/payments', { invoiceId: inv.id, amount: 10, method: 'UPI' }); // not sent yet
  assert.equal((await ok(accountant, 'POST', `/invoices/${inv.id}/send`)).status, 'Sent');
  await fails(409, accountant, 'PUT', `/invoices/${inv.id}`, { discount: 0 });

  const two = await Promise.all([1, 2].map(() => call(accountant, 'POST', '/payments', { invoiceId: inv.id, amount: 600, method: 'UPI' })));
  assert.deepEqual(two.map((r) => r.status).sort(), [201, 409]); // together they exceed the balance
  const rest = await ok(accountant, 'POST', '/payments', { invoiceId: inv.id, amount: 408, method: 'NEFT', status: 'Pending' });
  assert.equal((await ok(accountant, 'GET', `/invoices/${inv.id}`)).status, 'Partially Paid');
  await ok(accountant, 'PATCH', `/payments/${rest.id}/status`, { status: 'Completed' });
  assert.equal((await ok(accountant, 'GET', `/invoices/${inv.id}`)).status, 'Paid');
  await ok(accountant, 'PATCH', `/payments/${rest.id}/status`, { status: 'Refunded' });
  assert.equal((await ok(accountant, 'GET', `/invoices/${inv.id}`)).balance, 408);
});

test('reports add up', async () => {
  const q = '?from=2026-12-01&to=2026-12-31';
  const f = await ok(admin, 'GET', `/reports/financial${q}`);
  const spent = f.breakdown.reduce((s, b) => s + b.value, 0);
  assert.ok(Math.abs(f.totals.expenses - spent) < 0.01);
  const t = await ok(admin, 'GET', `/reports/trips${q}`);
  assert.equal(t.byStatus.reduce((s, b) => s + b.value, 0), t.total);
  const v = (await ok(admin, 'GET', `/reports/vehicles${q}`)).data.find((x) => x.id === 'VH-1001');
  assert.deepEqual([v.trips, v.revenue, v.fuel, v.maintenance, v.other], [2, 79500, 37392, 12400, 640]);
});

test('users: invite, reset, and no privilege escalation', async () => {
  const role = await ok(admin, 'POST', '/roles', { name: 'HR', permissions: { Users: ['create', 'edit', 'delete'] } });
  assert.deepEqual(role.permissions.Users, ['view', 'create', 'edit', 'delete']); // write implies view
  const u = await ok(admin, 'POST', '/users', { name: 'Hari', email: 'Hari@x.test', role: 'HR', sendInvite: 'on', require2fa: 'on' });
  assert.equal(u.invitePending, true);
  const token = /token=(\S+)/.exec(mails.at(-1))[1];
  await fails(400, null, 'POST', '/auth/reset-password', { token, password: 'weak' });
  await ok(null, 'POST', '/auth/reset-password', { token, password: 'Strong@123' });
  await fails(400, null, 'POST', '/auth/reset-password', { token, password: 'Strong@123' }); // single use
  const hr = await login('hari@x.test', 'Strong@123');

  await fails(403, hr, 'PUT', `/users/${u.id}`, { role: 'Super Admin' });
  await fails(403, hr, 'POST', '/users', { name: 'Z', email: 'z@x.test', role: 'Fleet Manager' });
  await fails(403, hr, 'PUT', '/users/US-1', { email: 'hari2@x.test' });
  await fails(403, hr, 'DELETE', '/users/US-1');
  await fails(403, hr, 'PUT', `/roles/${role.id}`, { permissions: {} });
  await fails(409, admin, 'PUT', '/users/US-1', { role: 'Viewer' }); // last Super Admin
  await fails(409, admin, 'PUT', '/roles/RL-1', { name: 'x' });

  await ok(admin, 'PUT', `/users/${u.id}`, { status: 'Inactive' });
  await fails(401, hr, 'GET', '/auth/me'); // signed out at once

  const n = mails.length;
  await ok(null, 'POST', '/auth/forgot-password', { email: 'nobody@x.test' });
  await ok(null, 'POST', '/auth/forgot-password', { email: 'rohit@fleetflow.in' });
  await until(() => mails.length > n);
  assert.match(mails.at(-1), /rohit@/);
});

test('settings', async () => {
  await fails(403, dispatcher, 'PUT', '/settings/general', { gst: 5 });
  const s = await ok(admin, 'PUT', '/settings/general', { gst: '18', n_expense: 'on' });
  assert.deepEqual([s.gst, s.n_expense, s.currency], [18, true, 'INR']);
  await fails(400, admin, 'PUT', '/settings/company', { website: 'javascript:alert(1)' });
});

test('background checks and per-user notifications', async () => {
  const before_ = (await pool.query('SELECT count(*)::int AS n FROM notifications')).rows[0].n;
  await pool.query(`UPDATE vehicles SET insurance_expiry = current_date + 5 WHERE id = 'VH-1008'`);
  await pool.query(`UPDATE trips SET start_at = now() - interval '9 hours', end_at = now() - interval '3 hours' WHERE id = 'TR-5001'`);
  await runChecks();
  const first = (await pool.query('SELECT count(*)::int AS n FROM notifications')).rows[0].n;
  assert.ok(first > before_);
  await runChecks();
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM notifications')).rows[0].n, first); // no repeats
  assert.equal((await ok(admin, 'GET', '/trips/TR-5001')).status, 'Delayed');

  const mine = await ok(dispatcher, 'GET', '/notifications');
  assert.ok(mine.data.length && mine.data.every((n) => !n.title.includes('Payment'))); // no finance for dispatchers
  await ok(dispatcher, 'DELETE', `/notifications/${mine.data[0].id}`);
  await ok(dispatcher, 'PATCH', `/notifications/${mine.data[1].id}/read`);
  assert.equal((await ok(dispatcher, 'GET', '/notifications')).unread, mine.unread - 2);
  await ok(dispatcher, 'POST', '/notifications/read-all');
  assert.equal((await ok(dispatcher, 'GET', '/notifications')).unread, 0);
  assert.ok((await ok(admin, 'GET', '/notifications')).unread > 0);
});

test('documents', async () => {
  const form = (type, content, entityId = 'VH-1001') => {
    const f = new FormData();
    f.set('entityType', 'vehicles'); f.set('entityId', entityId); f.set('kind', 'rc');
    f.set('file', new Blob([content], { type }), 'RC – book.pdf');
    return f;
  };
  const doc = await ok(admin, 'POST', '/documents', form('application/pdf', '%PDF-1.4 test'));
  assert.equal(doc.fileName, 'RC – book.pdf');
  assert.equal(doc.storedName, undefined);
  assert.equal((await call(dispatcher, 'GET', `/documents/${doc.id}/file`)).body, '%PDF-1.4 test');
  await fails(403, accountant, 'GET', `/documents/${doc.id}/file`);
  await fails(403, dispatcher, 'POST', '/documents', form('application/pdf', '%PDF-1.4'));
  await fails(400, admin, 'POST', '/documents', form('text/html', '<script>'));
  await fails(400, admin, 'POST', '/documents', form('image/png', '<script>'));
  await fails(404, admin, 'POST', '/documents', form('application/pdf', '%PDF-1.4', 'VH-0'));
  await ok(admin, 'DELETE', `/documents/${doc.id}`);
  assert.equal(fs.readdirSync(uploads).length, 0);
});

test('mobile app: customers book, drivers deliver, admins manage', async () => {
  const appCall = (token, method, url_, body) => call(token, method, `/app${url_}`, body);
  const appOk = async (...a) => {
    const r = await appCall(...a);
    assert.ok(r.status < 300, `${a[1]} /app${a[2]} → ${r.status} ${JSON.stringify(r.body)}`);
    return r.body;
  };
  const appFails = async (status, ...a) => {
    const r = await appCall(...a);
    assert.equal(r.status, status, `${a[1]} /app${a[2]} → ${r.status} ${JSON.stringify(r.body)}`);
    return r.body;
  };
  const signIn = async (phone, role) => {
    const sent = await appOk(null, 'POST', '/auth/otp', { phone, role });
    assert.equal(sent.demoCode, '1234'); // fixed code outside production
    await appFails(400, null, 'POST', '/auth/verify', { phone, role, code: '9999' });
    return (await appOk(null, 'POST', '/auth/verify', { phone, role, code: '1234' })).token;
  };

  await appFails(401, null, 'GET', '/me');
  await appFails(404, null, 'POST', '/auth/otp', { phone: '9000000001', role: 'driver' }); // not a fleet driver
  await appFails(400, null, 'POST', '/auth/otp', { phone: '123', role: 'customer' });

  const cust = await signIn('+91 90000 00002', 'customer'); // new number: account is created
  const me = await appOk(cust, 'GET', '/me');
  assert.equal(me.role, 'customer');
  assert.equal(me.user.phone, '+91 90000 00002');
  await appOk(cust, 'PUT', '/me', { name: 'Test Customer', email: 'test@example.com', company: 'Acme' });
  await appOk(cust, 'PUT', '/me/preferences', { sms: true });
  assert.equal((await appOk(cust, 'GET', '/me')).user.preferences.sms, true);

  const addr = await appOk(cust, 'POST', '/addresses', { label: 'Home', address: '1 Main Road', city: 'Pune' });
  assert.equal((await appOk(cust, 'GET', '/addresses')).data.length, 1);
  await appOk(cust, 'DELETE', `/addresses/${addr.id}`);

  const booking = {
    from: { name: 'Sender', phone: '9000000002', address: 'A Road', city: 'Pune' },
    to: { name: 'Receiver', phone: '9000000003', address: 'B Road', city: 'Pune' },
    packageType: 'Parcel', weight: 2, vehicle: 'Bike', express: true, payment: 'Wallet', promo: 'FAST20',
  };
  await appFails(409, cust, 'POST', '/shipments', booking); // empty wallet
  await appFails(400, cust, 'POST', '/shipments', { ...booking, weight: 50 }); // too heavy for a bike
  await appFails(400, cust, 'POST', '/shipments', { ...booking, promo: 'NOPE' });
  await appFails(501, cust, 'POST', '/wallet/top-up', { amount: 1000 }); // demo mode only
  await pool.query(`UPDATE customers SET wallet = 1000 WHERE phone = '9000000002'`);
  const order = await appOk(cust, 'POST', '/shipments', booking);
  assert.equal(order.status, 'Pending');
  assert.ok(order.discount > 0 && order.price > 0);
  assert.equal(order.history[0].note, 'Order placed');
  assert.equal((await appOk(cust, 'GET', '/wallet')).balance, 1000 - order.price);
  assert.ok((await appOk(cust, 'GET', '/notifications')).data.some((n) => n.title === 'Booking confirmed'));
  await appFails(403, cust, 'POST', `/shipments/${order.id}/advance`); // demo mode only

  // DR-201 Rajesh Kumar, +91 98200 11223 in the fleet data
  const drv = await signIn('9820011223', 'driver');
  assert.equal((await appOk(drv, 'GET', '/me')).driver.id, 'DR-201');
  await appFails(403, drv, 'GET', '/shipments');
  await appFails(403, cust, 'GET', '/jobs');
  assert.ok((await appOk(drv, 'GET', '/jobs')).data.some((j) => j.id === order.id && j.status === 'Available'));
  await appFails(409, drv, 'POST', `/jobs/${order.id}/accept`); // offline
  await appOk(drv, 'PUT', '/me/online', { online: true });
  assert.equal((await appOk(drv, 'POST', `/jobs/${order.id}/accept`)).status, 'Accepted');
  assert.equal((await appOk(cust, 'GET', `/shipments/${order.id}`)).driver.name, 'Rajesh Kumar');
  await appFails(409, drv, 'POST', `/jobs/${order.id}/deliver`, { otp: '1234' }); // not picked up yet
  assert.equal((await appOk(drv, 'POST', `/jobs/${order.id}/pickup`)).status, 'Picked Up');

  await appOk(cust, 'POST', `/shipments/${order.id}/messages`, { text: 'Call me please' });
  const chat = await appOk(drv, 'GET', `/shipments/${order.id}/messages`);
  assert.equal(chat.data[0].sender, 'customer');
  await appOk(drv, 'POST', `/shipments/${order.id}/messages`, { text: 'On my way' });
  assert.equal((await appOk(cust, 'GET', `/shipments/${order.id}/messages?after=${chat.data[0].id}`)).data.length, 1);

  await appFails(400, drv, 'POST', `/jobs/${order.id}/deliver`, { otp: '0000' });
  assert.equal((await appOk(drv, 'POST', `/jobs/${order.id}/deliver`, { otp: '1234' })).status, 'Delivered');
  const done = await appOk(cust, 'GET', `/shipments/${order.id}`);
  assert.deepEqual(done.history.map((h) => h.status), ['Pending', 'Picked Up', 'In Transit', 'Out for Delivery', 'Delivered']);
  assert.equal(done.deliveryOtp, null);
  await appFails(409, cust, 'POST', `/shipments/${order.id}/cancel`);
  await appOk(cust, 'POST', `/shipments/${order.id}/rate`, { stars: 4 });
  await appFails(409, cust, 'POST', `/shipments/${order.id}/rate`, { stars: 5 });

  const earned = await appOk(drv, 'GET', '/earnings');
  assert.equal(earned.earnings.today, earned.trips[0].pay);
  assert.equal(earned.earnings.balance, earned.trips[0].pay);
  assert.equal(earned.earnings.week.length, 7);
  await appFails(409, drv, 'POST', '/earnings/withdraw'); // no bank account yet
  await pool.query(`UPDATE drivers SET bank_account = 'HDFC ••••1111' WHERE id = 'DR-201'`);
  assert.equal((await appOk(drv, 'POST', '/earnings/withdraw')).amount, earned.trips[0].pay);
  await appFails(409, drv, 'POST', '/earnings/withdraw'); // nothing left

  // Cancelling a wallet booking refunds it.
  const second = await appOk(cust, 'POST', '/shipments', { ...booking, promo: null, express: false });
  const before_ = (await appOk(cust, 'GET', '/wallet')).balance;
  assert.equal((await appOk(cust, 'POST', `/shipments/${second.id}/cancel`)).status, 'Cancelled');
  assert.equal((await appOk(cust, 'GET', '/wallet')).balance, before_ + second.price);

  // Admin panel
  const list = await ok(admin, 'GET', '/shipments?status=Delivered');
  assert.ok(list.data.some((s) => s.id === order.id && s.driverName === 'Rajesh Kumar'));
  assert.equal((await ok(admin, 'GET', `/shipments/${order.id}`)).messages.length, 2);
  assert.ok((await ok(admin, 'GET', '/shipments/stats/summary')).deliveredToday >= 1);
  await ok(dispatcher, 'GET', '/shipments');
  const third = await appOk(cust, 'POST', '/shipments', { ...booking, promo: null, payment: 'Cash' });
  await fails(409, admin, 'PATCH', `/shipments/${third.id}/status`, { status: 'Picked Up' }); // no driver
  await ok(dispatcher, 'PATCH', `/shipments/${third.id}/assign`, { driverId: 'DR-203' });
  await fails(409, admin, 'PATCH', `/shipments/${third.id}/assign`, { driverId: 'DR-207' }); // suspended
  assert.equal((await ok(admin, 'PATCH', `/shipments/${third.id}/status`, { status: 'Out for Delivery' })).status, 'Out for Delivery');
  assert.equal((await ok(admin, 'PATCH', `/shipments/${third.id}/status`, { status: 'Cancelled', reason: 'Address not found' })).status, 'Cancelled');

  const payout = (await ok(accountant, 'GET', '/payouts')).data[0];
  assert.equal(payout.status, 'Processing');
  assert.equal((await ok(accountant, 'PATCH', `/payouts/${payout.id}`, { status: 'Paid' })).status, 'Paid');

  const customer = (await ok(admin, 'GET', '/customers?search=9000000002')).data[0];
  assert.equal(customer.shipments, 3);
  await ok(admin, 'POST', `/customers/${customer.id}/wallet`, { amount: 50, note: 'Goodwill' });
  await ok(admin, 'PATCH', `/customers/${customer.id}`, { status: 'Blocked' });
  await appFails(401, cust, 'GET', '/me'); // signed out
  await appFails(403, null, 'POST', '/auth/otp', { phone: '9000000002', role: 'customer' });

  await appOk(drv, 'POST', '/auth/logout');
  await appFails(401, drv, 'GET', '/me');

  // Demo data loads into a database that has no other customers.
  await pool.query('TRUNCATE customers CASCADE');
  const { seedApp } = await import('../scripts/seed-app.js');
  assert.equal(await seedApp(), true);
  assert.equal(await seedApp(), false);
  const arjun = await signIn('9876543210', 'customer');
  const mine = await appOk(arjun, 'GET', '/shipments');
  assert.equal(mine.data.length, 6);
  assert.equal((await appOk(arjun, 'GET', '/wallet')).balance, 2450);
  const rajesh = await signIn('9820011223', 'driver');
  assert.ok((await appOk(rajesh, 'GET', '/earnings')).earnings.week.some((d) => d.amount > 0));
});
