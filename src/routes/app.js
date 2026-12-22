// API for the LogiX mobile app: customers book and track parcels, fleet drivers deliver them.
// The app signs in with a phone number and a one-time code, then sends "Authorization: Bearer <token>".
import crypto from 'node:crypto';
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { config } from '../config.js';
import { insert, one, pool, rows, tx, update } from '../db.js';
import { lock } from '../lib/crud.js';
import { badRequest, conflict, forbidden, HttpError, notFound } from '../lib/errors.js';
import { hashToken, newToken } from '../lib/tokens.js';
import { distanceKm, PROMOS, quote, VEHICLES } from '../lib/pricing.js';
import { ACTIVE, addEvent, assignDriver, FLOW, moveWallet, notifyCustomer, refreshDriverRating, setStatus } from '../lib/shipment-logic.js';
import { email, int, num, oneOf, opt, parse, str, z } from '../lib/validate.js';

export const mobile = Router();

const DEMO_PHONES = { customer: '9876543210', driver: '9820011223' };
// Without an SMS provider the code is always 1234 (demo mode and local development).
const fixedCode = () => config.demoData || !config.production;
const newCode = () => (fixedCode() ? '1234' : String(crypto.randomInt(1000, 10000)));

const phone = z.string().transform((s) => s.replace(/\D/g, '').slice(-10)).pipe(z.string().regex(/^\d{10}$/, 'Enter a valid 10-digit mobile number'));
const role = oneOf('customer', 'driver');
const limit = (max) => rateLimit({
  windowMs: 15 * 60_000, limit: max, standardHeaders: 'draft-8', legacyHeaders: false, message: { error: 'Too many attempts. Try again in 15 minutes.' },
});
const driverByPhone = (c, p) => one(c, `SELECT id, name, status FROM drivers WHERE right(regexp_replace(phone, '\\D', '', 'g'), 10) = $1 ORDER BY id LIMIT 1`, [p]);
const prettyPhone = (p) => (/^\d{10}$/.test(p) ? `+91 ${p.slice(0, 5)} ${p.slice(5)}` : p);
const place = (a) => `${a.address}, ${a.city}`;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// ───────────── Sign in ─────────────
mobile.get('/config', (_req, res) => {
  res.json({ demo: config.demoData, otpHint: fixedCode() ? '1234' : null, demoPhones: config.demoData ? DEMO_PHONES : null });
});

mobile.post('/auth/otp', limit(10), async (req, res) => {
  const body = parse(z.object({ phone, role }), req.body);
  if (body.role === 'driver') {
    const d = await driverByPhone(pool, body.phone);
    if (!d) throw notFound('This number is not registered as a driver. Ask your fleet manager to add it to your driver profile.');
    if (d.status === 'Suspended') throw forbidden('Your driver account is suspended. Contact your fleet manager.');
  } else {
    const c = await one(pool, 'SELECT status FROM customers WHERE phone = $1', [body.phone]);
    if (c?.status === 'Blocked') throw forbidden('This account is blocked. Contact LogiX support.');
  }
  const code = newCode();
  await pool.query(`INSERT INTO otp_codes (phone, role, code_hash, expires_at) VALUES ($1, $2, $3, now() + interval '5 minutes')
    ON CONFLICT (phone, role) DO UPDATE SET code_hash = EXCLUDED.code_hash, attempts = 0, expires_at = EXCLUDED.expires_at`, [body.phone, body.role, hashToken(code)]);
  if (!fixedCode()) console.log(`[OTP] ${body.role} ${body.phone}: ${code}  (connect an SMS provider in src/routes/app.js to text this instead)`);
  res.json({ message: `OTP sent to ${prettyPhone(body.phone)}`, ...(fixedCode() && { demoCode: code }) });
});

mobile.post('/auth/verify', limit(20), async (req, res) => {
  const body = parse(z.object({ phone, role, code: z.string().regex(/^\d{4}$/, 'Enter the 4-digit code') }), req.body);
  // Count the attempt first, so wrong guesses are limited even if the request fails later.
  const otp = await one(pool, 'UPDATE otp_codes SET attempts = attempts + 1 WHERE phone = $1 AND role = $2 AND expires_at > now() RETURNING code_hash, attempts', [body.phone, body.role]);
  if (!otp) throw badRequest('This code has expired. Tap "Resend OTP".');
  if (otp.attempts > 5) throw new HttpError(429, 'Too many wrong codes. Tap "Resend OTP" for a new one.');
  if (otp.codeHash !== hashToken(body.code)) throw badRequest('Incorrect OTP');
  await pool.query('DELETE FROM otp_codes WHERE phone = $1 AND role = $2', [body.phone, body.role]);

  let member;
  if (body.role === 'driver') {
    const d = await driverByPhone(pool, body.phone);
    if (!d || d.status === 'Suspended') throw forbidden('This driver account cannot sign in. Contact your fleet manager.');
    member = { driverId: d.id };
  } else {
    const c = await one(pool, `INSERT INTO customers (phone, last_login) VALUES ($1, now())
      ON CONFLICT (phone) DO UPDATE SET last_login = now() RETURNING id, status`, [body.phone]);
    if (c.status === 'Blocked') throw forbidden('This account is blocked. Contact LogiX support.');
    member = { customerId: c.id };
  }
  const token = newToken();
  await insert(pool, 'app_sessions', { ...member, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + 60 * 86400_000) });
  res.json({ token, role: body.role, demo: config.demoData });
});

// ───────────── Signed in ─────────────
mobile.use(async (req, _res, next) => {
  const [scheme, token] = (req.get('authorization') ?? '').split(' ');
  const s = scheme === 'Bearer' && token && (await one(pool, `
    SELECT s.id, s.customer_id, s.driver_id, s.last_seen_at, c.status AS customer_status, d.status AS driver_status
    FROM app_sessions s LEFT JOIN customers c ON c.id = s.customer_id LEFT JOIN drivers d ON d.id = s.driver_id
    WHERE s.token_hash = $1 AND s.expires_at > now()`, [hashToken(token)]));
  if (!s) throw new HttpError(401, 'Please log in again');
  if (s.customerStatus === 'Blocked' || s.driverStatus === 'Suspended') throw forbidden('This account is blocked. Contact LogiX support.');
  if (Date.now() - s.lastSeenAt > 60_000) await pool.query('UPDATE app_sessions SET last_seen_at = now() WHERE id = $1', [s.id]);
  req.member = s.customerId ? { role: 'customer', id: s.customerId, sessionId: s.id } : { role: 'driver', id: s.driverId, sessionId: s.id };
  next();
});
const only = (r) => (req, _res, next) => {
  if (req.member.role !== r) throw forbidden(`Only ${r}s can do this`);
  next();
};
const customer = only('customer');
const driver = only('driver');

mobile.post('/auth/logout', async (req, res) => {
  await pool.query('DELETE FROM app_sessions WHERE id = $1', [req.member.sessionId]);
  if (req.member.role === 'driver') await pool.query('UPDATE drivers SET online = false, online_since = NULL WHERE id = $1', [req.member.id]);
  res.status(204).end();
});

// ───────────── Profiles ─────────────
const toUser = (c) => ({
  id: c.id, name: c.name, phone: prettyPhone(c.phone), email: c.email ?? '', company: c.company ?? '', wallet: c.wallet, rating: c.rating, preferences: c.preferences,
});

function expiry(label, date) {
  if (!date) return [label, 'Not on file'];
  const days = Math.ceil((new Date(date) - Date.now()) / 86400_000);
  return [label, days < 0 ? 'Expired' : days <= 30 ? `Expires in ${days} days` : 'Verified'];
}

async function driverProfile(c, id) {
  const d = await one(c, `
    SELECT d.*, v.registration, v.type AS vehicle_type, v.insurance_expiry,
      d.prior_trips + (SELECT count(*) FROM trips t WHERE t.driver_id = d.id AND t.status = 'Delivered')
                    + (SELECT count(*) FROM shipments s WHERE s.driver_id = d.id AND s.status = 'Delivered') AS deliveries,
      (SELECT count(*) FROM shipments s WHERE s.driver_id = d.id) AS accepted,
      (SELECT count(*) FROM job_declines j WHERE j.driver_id = d.id) AS declined
    FROM drivers d LEFT JOIN vehicles v ON v.driver_id = d.id WHERE d.id = $1`, [id]);
  if (!d) throw new HttpError(401, 'Please log in again');
  const parts = (d.address ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const joined = d.joinedOn ? `${MONTHS[Number(d.joinedOn.slice(5, 7)) - 1]} ${d.joinedOn.slice(0, 4)}` : '—';
  return {
    id: d.id, name: d.name, phone: d.phone, rating: d.rating, joined,
    city: d.city ?? (parts.length > 1 ? parts[parts.length - 2] : parts[0]) ?? '—',
    vehicleType: d.vehicleType ?? 'No vehicle assigned', vehicleNo: d.registration ?? '—', license: d.licenseNo,
    bank: d.bankAccount ?? 'Not added', online: d.online, deliveries: d.deliveries,
    acceptance: d.accepted + d.declined ? `${Math.round((d.accepted / (d.accepted + d.declined)) * 100)}%` : '—',
    docs: [
      expiry('Driving licence', d.licenseExpiry),
      ['Vehicle RC', d.registration ? 'Verified' : 'No vehicle assigned'],
      expiry('Insurance', d.insuranceExpiry),
      ['Aadhaar / ID', 'Verified'],
    ],
  };
}

mobile.get('/me', async (req, res) => {
  if (req.member.role === 'driver') return res.json({ role: 'driver', driver: await driverProfile(pool, req.member.id), demo: config.demoData });
  res.json({ role: 'customer', user: toUser(await one(pool, 'SELECT * FROM customers WHERE id = $1', [req.member.id])), demo: config.demoData });
});

mobile.put('/me', async (req, res) => {
  if (req.member.role === 'driver') {
    const data = parse(z.object({ name: str(80) }), req.body);
    await update(pool, 'drivers', req.member.id, data);
    return res.json({ driver: await driverProfile(pool, req.member.id) });
  }
  const data = parse(z.object({ name: str(80), email: opt(email), company: opt(str(120)) }), req.body, { updating: true });
  res.json({ user: toUser(await update(pool, 'customers', req.member.id, data)) });
});

mobile.put('/me/preferences', customer, async (req, res) => {
  const prefs = parse(z.object({ push: z.boolean(), sms: z.boolean(), email: z.boolean() }).partial(), req.body);
  const c = await one(pool, 'UPDATE customers SET preferences = preferences || $2::jsonb, updated_at = now() WHERE id = $1 RETURNING *', [req.member.id, JSON.stringify(prefs)]);
  res.json({ user: toUser(c) });
});

mobile.put('/me/online', driver, async (req, res) => {
  const { online } = parse(z.object({ online: z.boolean() }), req.body);
  await pool.query(`UPDATE drivers SET online = $2, online_since = CASE WHEN $2 THEN coalesce(online_since, now()) END, updated_at = now() WHERE id = $1`, [req.member.id, online]);
  res.json({ online });
});

// ───────────── Customer: shipments ─────────────
const SHIPMENT_SQL = `
  SELECT s.*, d.name AS driver_name, d.phone AS driver_phone, d.rating AS driver_rating, v.registration AS driver_vehicle
  FROM shipments s LEFT JOIN drivers d ON d.id = s.driver_id LEFT JOIN vehicles v ON v.driver_id = s.driver_id`;

const toOrder = (s, events) => ({
  id: s.id, from: s.pickup, to: s.dropoff, packageType: s.packageType, weight: s.weightKg, vehicle: s.vehicleType,
  express: s.express, insurance: s.insurance, notes: s.notes, distance: s.distanceKm, price: s.price, discount: s.discount,
  payment: s.paymentMethod, status: s.status, createdAt: s.createdAt, eta: s.eta, rated: s.rating,
  deliveryOtp: ACTIVE.includes(s.status) ? s.deliveryOtp : null,
  driver: s.driverId ? { name: s.driverName, phone: s.driverPhone, vehicle: s.driverVehicle ?? '—', rating: s.driverRating } : null,
  history: events.map((e) => ({ status: e.status, note: e.note, time: e.createdAt })),
});

async function orders(c, where, params) {
  const list = await rows(c, `${SHIPMENT_SQL} WHERE ${where} ORDER BY s.created_at DESC LIMIT 200`, params);
  if (!list.length) return [];
  const events = await rows(c, 'SELECT shipment_id, status, note, created_at FROM shipment_events WHERE shipment_id = ANY($1) ORDER BY created_at, id', [list.map((s) => s.id)]);
  return list.map((s) => toOrder(s, events.filter((e) => e.shipmentId === s.id)));
}
const myOrder = async (req) => {
  const [o] = await orders(pool, 's.id = $1 AND s.customer_id = $2', [req.params.id, req.member.id]);
  if (!o) throw notFound(`No shipment found for ${req.params.id}`);
  return o;
};
/** Locks one of the signed-in customer's shipments inside a transaction. */
async function lockMine(c, req) {
  const s = await lock(c, 'shipments', req.params.id);
  if (s.customerId !== req.member.id) throw notFound(`No shipment found for ${req.params.id}`);
  return s;
}

mobile.get('/shipments', customer, async (req, res) => res.json({ data: await orders(pool, 's.customer_id = $1', [req.member.id]) }));
mobile.get('/shipments/:id', customer, async (req, res) => res.json(await myOrder(req)));

const contact = z.object({ name: str(80), phone: z.string().regex(/^\d{10}$/, '10 digits'), address: str(300), city: str(80) });
mobile.post('/shipments', customer, async (req, res) => {
  const b = parse(z.object({
    from: contact, to: contact,
    packageType: oneOf('Documents', 'Parcel', 'Electronics', 'Food', 'Furniture', 'Fragile'),
    weight: num(0.1, 3000), vehicle: oneOf('Bike', 'Mini Truck', 'Truck'),
    express: z.boolean().default(false), insurance: z.boolean().default(false),
    notes: opt(str(500)), payment: oneOf('Wallet', 'UPI', 'Card', 'Cash'),
    promo: opt(z.string().trim().toUpperCase().max(20)),
  }), req.body);
  const v = VEHICLES.find((x) => x.key === b.vehicle);
  if (b.weight > v.maxKg) throw badRequest(`${v.key} carries up to ${v.maxKg} kg. Choose a bigger vehicle.`, { fields: { weight: `Up to ${v.maxKg} kg` } });
  if (b.promo && !PROMOS[b.promo]) throw badRequest('Invalid promo code');
  if (b.promo && PROMOS[b.promo].expressOnly && !b.express) throw badRequest(`${b.promo} only works with Express delivery`);

  const distance = distanceKm(b.from.city, b.to.city);
  const q = quote({ ...b, distance });
  const id = await tx(async (c) => {
    const s = await insert(c, 'shipments', {
      customerId: req.member.id, pickup: JSON.stringify(b.from), dropoff: JSON.stringify(b.to), packageType: b.packageType,
      weightKg: b.weight, vehicleType: b.vehicle, express: b.express, insurance: b.insurance, notes: b.notes, distanceKm: distance,
      price: q.total, discount: q.discount, promoCode: q.discount ? b.promo : null, paymentMethod: b.payment,
      driverPay: q.driverPay, eta: q.eta, deliveryOtp: newCode(),
    });
    await addEvent(c, s.id, 'Pending', 'Order placed');
    if (b.payment === 'Wallet') await moveWallet(c, req.member.id, -q.total, 'Payment', { shipmentId: s.id, note: `Shipment · ${s.id}` });
    await notifyCustomer(c, req.member.id, { title: 'Booking confirmed', body: `${s.id} is booked. We are assigning a driver.`, icon: 'checkmark-done-outline', shipmentId: s.id });
    return s.id;
  });
  req.params.id = id;
  res.status(201).json(await myOrder(req));
});

mobile.post('/shipments/:id/cancel', customer, async (req, res) => {
  await tx(async (c) => setStatus(c, await lockMine(c, req), 'Cancelled', { by: 'customer' }));
  res.json(await myOrder(req));
});

mobile.post('/shipments/:id/rate', customer, async (req, res) => {
  const { stars } = parse(z.object({ stars: int(1, 5) }), req.body);
  await tx(async (c) => {
    const s = await lockMine(c, req);
    if (s.status !== 'Delivered') throw conflict('You can rate a shipment once it is delivered');
    if (s.rating) throw conflict('You already rated this delivery');
    await update(c, 'shipments', s.id, { rating: stars });
    await refreshDriverRating(c, s.driverId);
  });
  res.json(await myOrder(req));
});

/** Demo mode only: moves a shipment one step forward, finding a driver if needed, so the whole flow can be tried alone. */
mobile.post('/shipments/:id/advance', customer, async (req, res) => {
  if (!config.demoData) throw forbidden('Status updates come from your driver');
  await tx(async (c) => {
    let s = await lockMine(c, req);
    const next = FLOW[FLOW.indexOf(s.status) + 1];
    if (!next) throw conflict(`This shipment is already ${s.status}`);
    if (!s.driverId) {
      const d = await one(c, `SELECT id FROM drivers d WHERE status <> 'Suspended'
        AND NOT EXISTS (SELECT 1 FROM shipments x WHERE x.driver_id = d.id AND x.status IN ('Pending','Picked Up','In Transit','Out for Delivery'))
        ORDER BY online DESC, random() LIMIT 1`);
      if (!d) throw conflict('No driver is free right now. Try again in a minute.');
      await assignDriver(c, s, d.id);
      s = await lock(c, 'shipments', s.id);
    }
    await setStatus(c, s, next, { by: 'customer' });
  });
  res.json(await myOrder(req));
});

// ───────────── Chat (customer ↔ assigned driver) ─────────────
async function chatShipment(req) {
  const s = await one(pool, 'SELECT id, customer_id, driver_id FROM shipments WHERE id = $1', [req.params.id]);
  const mine = s && (req.member.role === 'customer' ? s.customerId === req.member.id : s.driverId === req.member.id);
  if (!mine) throw notFound(`No shipment found for ${req.params.id}`);
  return s;
}
const toMessage = (m) => ({ id: m.id, sender: m.sender, text: m.body, time: m.createdAt });

mobile.get('/shipments/:id/messages', async (req, res) => {
  const s = await chatShipment(req);
  const after = Number(req.query.after) || 0;
  res.json({ data: (await rows(pool, 'SELECT * FROM shipment_messages WHERE shipment_id = $1 AND id > $2 ORDER BY id LIMIT 200', [s.id, after])).map(toMessage) });
});
mobile.post('/shipments/:id/messages', limit(120), async (req, res) => {
  const s = await chatShipment(req);
  const { text } = parse(z.object({ text: str(1000) }), req.body);
  res.status(201).json(toMessage(await insert(pool, 'shipment_messages', { shipmentId: s.id, sender: req.member.role, body: text })));
});

// ───────────── Customer: wallet, addresses, notifications ─────────────
mobile.get('/wallet', customer, async (req, res) => {
  const { wallet } = await one(pool, 'SELECT wallet FROM customers WHERE id = $1', [req.member.id]);
  const list = await rows(pool, 'SELECT id, amount, kind, note, created_at FROM wallet_transactions WHERE customer_id = $1 ORDER BY created_at DESC, id DESC LIMIT 100', [req.member.id]);
  res.json({ balance: wallet, transactions: list.map((t) => ({ id: String(t.id), label: t.note ?? t.kind, amount: t.amount, time: t.createdAt })) });
});

mobile.post('/wallet/top-up', customer, async (req, res) => {
  // There is no payment gateway yet, so money can only be added in demo mode.
  if (!config.demoData) throw new HttpError(501, 'Adding money is not available yet. Pay by UPI, card or cash at booking.');
  const { amount } = parse(z.object({ amount: int(10, 50000) }), req.body);
  const balance = await tx((c) => moveWallet(c, req.member.id, amount, 'Top-up', { note: 'Added via UPI' }));
  res.json({ balance });
});

mobile.get('/addresses', customer, async (req, res) => {
  res.json({ data: await rows(pool, 'SELECT id, label, name, phone, address, city FROM customer_addresses WHERE customer_id = $1 ORDER BY created_at', [req.member.id]) });
});
mobile.post('/addresses', customer, async (req, res) => {
  const a = parse(z.object({ label: str(40), name: opt(str(80)), phone: opt(z.string().regex(/^\d{10}$/, '10 digits')), address: str(300), city: str(80) }), req.body);
  const { count } = await one(pool, 'SELECT count(*) FROM customer_addresses WHERE customer_id = $1', [req.member.id]);
  if (count >= 20) throw conflict('You can save up to 20 addresses');
  const row = await insert(pool, 'customer_addresses', { ...a, customerId: req.member.id });
  res.status(201).json({ id: row.id, label: row.label, name: row.name, phone: row.phone, address: row.address, city: row.city });
});
mobile.delete('/addresses/:id', customer, async (req, res) => {
  const { rowCount } = await pool.query('DELETE FROM customer_addresses WHERE id = $1 AND customer_id = $2', [req.params.id, req.member.id]);
  if (!rowCount) throw notFound('Address not found');
  res.status(204).end();
});

mobile.get('/notifications', customer, async (req, res) => {
  const list = await rows(pool, 'SELECT * FROM app_notifications WHERE customer_id = $1 ORDER BY created_at DESC, id DESC LIMIT 100', [req.member.id]);
  res.json({ data: list.map((n) => ({ id: String(n.id), title: n.title, body: n.body, icon: n.icon, shipmentId: n.shipmentId, read: n.read, time: n.createdAt })) });
});
mobile.post('/notifications/read-all', customer, async (req, res) => {
  await pool.query('UPDATE app_notifications SET read = true WHERE customer_id = $1 AND NOT read', [req.member.id]);
  res.status(204).end();
});
mobile.delete('/notifications', customer, async (req, res) => {
  await pool.query('DELETE FROM app_notifications WHERE customer_id = $1', [req.member.id]);
  res.status(204).end();
});

// ───────────── Driver: jobs ─────────────
function toJob(s, driverId) {
  const mine = s.driverId === driverId;
  return {
    id: s.id, pickup: place(s.pickup), drop: place(s.dropoff), fromCity: s.pickup.city, toCity: s.dropoff.city,
    distance: s.distanceKm, weight: s.weightKg, pay: s.driverPay, type: s.packageType, vehicle: s.vehicleType, express: s.express, notes: s.notes,
    status: !mine ? 'Available' : s.status === 'Pending' ? 'Accepted' : s.status === 'Delivered' ? 'Delivered' : 'Picked Up',
    sender: mine ? { name: s.pickup.name, phone: s.pickup.phone } : null,
    receiver: mine ? { name: s.dropoff.name, phone: s.dropoff.phone } : null,
  };
}

mobile.get('/jobs', driver, async (req, res) => {
  const me = req.member.id;
  const list = await rows(pool, `
    (SELECT * FROM shipments s WHERE status = 'Pending' AND driver_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM job_declines j WHERE j.shipment_id = s.id AND j.driver_id = $1)
     ORDER BY express DESC, created_at LIMIT 30)
    UNION ALL (SELECT * FROM shipments WHERE driver_id = $1 AND status IN ('Pending','Picked Up','In Transit','Out for Delivery') ORDER BY accepted_at)
    UNION ALL (SELECT * FROM shipments WHERE driver_id = $1 AND status = 'Delivered' ORDER BY delivered_at DESC LIMIT 30)`, [me]);
  res.json({ data: list.map((s) => toJob(s, me)) });
});

/** Locks a shipment and checks it is this driver's. */
async function lockJob(c, req) {
  const s = await lock(c, 'shipments', req.params.id);
  if (s.driverId !== req.member.id) throw notFound(`${req.params.id} is not one of your jobs`);
  return s;
}
const jobReply = async (req, res) => {
  const s = await one(pool, 'SELECT * FROM shipments WHERE id = $1', [req.params.id]);
  res.json(toJob(s, req.member.id));
};

mobile.post('/jobs/:id/accept', driver, async (req, res) => {
  await tx(async (c) => {
    const me = await one(c, 'SELECT online FROM drivers WHERE id = $1 FOR UPDATE', [req.member.id]);
    if (!me.online) throw conflict('Go online to accept requests');
    const s = await lock(c, 'shipments', req.params.id);
    if (s.status !== 'Pending' || s.driverId) throw conflict('Another driver already took this request');
    const busy = await one(c, `SELECT id FROM shipments WHERE driver_id = $1 AND status IN ('Pending','Picked Up','In Transit','Out for Delivery')`, [req.member.id]);
    if (busy) throw conflict(`Finish your current delivery (${busy.id}) first`);
    await assignDriver(c, s, req.member.id);
  });
  await jobReply(req, res);
});

mobile.post('/jobs/:id/decline', driver, async (req, res) => {
  const s = await one(pool, 'SELECT id, driver_id FROM shipments WHERE id = $1', [req.params.id]);
  if (!s) throw notFound(`${req.params.id} was not found`);
  if (s.driverId === req.member.id) throw conflict('You already accepted this job');
  await pool.query('INSERT INTO job_declines (driver_id, shipment_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [req.member.id, s.id]);
  res.status(204).end();
});

mobile.post('/jobs/:id/pickup', driver, async (req, res) => {
  await tx(async (c) => {
    const s = await lockJob(c, req);
    if (s.status !== 'Pending') throw conflict(`${s.id} is already ${s.status}`);
    await setStatus(c, s, 'Picked Up', { by: 'driver' });
  });
  await jobReply(req, res);
});

mobile.post('/jobs/:id/deliver', driver, async (req, res) => {
  const { otp } = parse(z.object({ otp: z.string().regex(/^\d{4}$/, 'Enter the 4-digit OTP') }), req.body);
  await tx(async (c) => {
    const s = await lockJob(c, req);
    if (s.status === 'Pending') throw conflict('Mark the parcel as picked up first');
    if (!ACTIVE.includes(s.status)) throw conflict(`${s.id} is already ${s.status}`);
    if (otp !== s.deliveryOtp) throw badRequest('Wrong OTP. Ask the receiver for the 4-digit code.');
    await setStatus(c, s, 'Delivered', { by: 'driver' });
  });
  await jobReply(req, res);
});

// ───────────── Driver: earnings ─────────────
async function earnings(c, id) {
  const t = await one(c, `SELECT
      coalesce(sum(driver_pay) FILTER (WHERE delivered_at::date = current_date), 0) AS today,
      count(*) FILTER (WHERE delivered_at::date = current_date) AS today_trips,
      coalesce(sum(driver_pay) FILTER (WHERE delivered_at >= date_trunc('week', now())), 0) AS week,
      count(*) FILTER (WHERE delivered_at >= date_trunc('week', now())) AS week_trips,
      coalesce(sum(driver_pay) FILTER (WHERE delivered_at >= date_trunc('month', now())), 0) AS month,
      count(*) FILTER (WHERE delivered_at >= date_trunc('month', now())) AS month_trips,
      coalesce(sum(driver_pay), 0) AS lifetime
    FROM shipments WHERE driver_id = $1 AND status = 'Delivered'`, [id]);
  const { paid } = await one(c, `SELECT coalesce(sum(amount), 0) AS paid FROM driver_payouts WHERE driver_id = $1 AND status <> 'Failed'`, [id]);
  const days = await rows(c, `
    SELECT to_char(d, 'Dy') AS day, d::date = current_date AS today, coalesce(sum(s.driver_pay), 0) AS amount
    FROM generate_series(current_date - 6, current_date, interval '1 day') d
    LEFT JOIN shipments s ON s.driver_id = $1 AND s.status = 'Delivered' AND s.delivered_at::date = d::date
    GROUP BY d ORDER BY d`, [id]);
  const { onlineSince } = await one(c, 'SELECT online_since FROM drivers WHERE id = $1', [id]);
  const history = await rows(c, `SELECT id, pickup, dropoff, driver_pay, distance_km, delivered_at FROM shipments
    WHERE driver_id = $1 AND status = 'Delivered' ORDER BY delivered_at DESC LIMIT 50`, [id]);
  return {
    earnings: {
      today: t.today, trips: t.todayTrips, balance: Math.max(0, t.lifetime - paid),
      onlineMins: onlineSince ? Math.floor((Date.now() - onlineSince) / 60_000) : 0,
      week: days.map((d) => ({ day: d.day, amount: d.amount, today: d.today })),
      totals: {
        Today: { amount: t.today, trips: t.todayTrips },
        Week: { amount: t.week, trips: t.weekTrips },
        Month: { amount: t.month, trips: t.monthTrips },
      },
    },
    trips: history.map((h) => ({
      id: h.id, from: place(h.pickup), to: place(h.dropoff), fromCity: h.pickup.city, toCity: h.dropoff.city,
      pay: h.driverPay, distance: h.distanceKm, time: h.deliveredAt,
    })),
  };
}

mobile.get('/earnings', driver, async (req, res) => res.json(await earnings(pool, req.member.id)));

mobile.post('/earnings/withdraw', driver, async (req, res) => {
  const amount = await tx(async (c) => {
    const d = await one(c, 'SELECT bank_account FROM drivers WHERE id = $1 FOR UPDATE', [req.member.id]); // one withdrawal at a time
    if (!d.bankAccount) throw conflict('No bank account on file. Ask your fleet manager to add it to your profile.');
    const { earnings: e } = await earnings(c, req.member.id);
    if (e.balance <= 0) throw conflict('Nothing to withdraw yet');
    await insert(c, 'driver_payouts', { driverId: req.member.id, amount: e.balance });
    return e.balance;
  });
  res.status(201).json({ amount, ...(await earnings(pool, req.member.id)) });
});
