// Admin panel view of the mobile app: parcel shipments, the customers who book them and driver payouts.
import { Router } from 'express';
import { one, pool, rows, tx, update } from '../db.js';
import { can } from '../middleware/auth.js';
import { find, list, lock } from '../lib/crud.js';
import { conflict } from '../lib/errors.js';
import { assignDriver, moveWallet, setStatus } from '../lib/shipment-logic.js';
import { int, oneOf, opt, parse, str, z } from '../lib/validate.js';

// ───────────── Shipments ─────────────
export const shipments = Router();

shipments.get('/', can('Shipments', 'view'), async (req, res) => {
  res.json(await list(req.query, {
    view: 'shipment_view', sort: 'created_at DESC', dateColumn: 'created_at',
    search: ['id', 'customer_name', 'customer_phone', 'from_city', 'to_city', 'driver_name'],
    filters: ['status', 'driverId', 'customerId', 'vehicleType', 'paymentMethod'],
  }));
});

/** Numbers for the admin Shipments page header. */
shipments.get('/stats/summary', can('Shipments', 'view'), async (_req, res) => {
  res.json(await one(pool, `SELECT
    count(*) FILTER (WHERE status = 'Pending' AND driver_id IS NULL) AS unassigned,
    count(*) FILTER (WHERE status IN ('Pending','Picked Up','In Transit','Out for Delivery')) AS active,
    count(*) FILTER (WHERE status = 'Delivered' AND delivered_at::date = current_date) AS delivered_today,
    coalesce(sum(price) FILTER (WHERE status <> 'Cancelled' AND created_at::date = current_date), 0) AS revenue_today
    FROM shipments`));
});

const detail = async (id) => {
  const s = await find(pool, 'shipment_view', id);
  const [events, messages] = await Promise.all([
    rows(pool, 'SELECT status, note, created_at FROM shipment_events WHERE shipment_id = $1 ORDER BY created_at, id', [id]),
    rows(pool, 'SELECT id, sender, body, created_at FROM shipment_messages WHERE shipment_id = $1 ORDER BY id', [id]),
  ]);
  return { ...s, events, messages };
};

shipments.get('/:id', can('Shipments', 'view'), async (req, res) => res.json(await detail(req.params.id)));

/** Give a pending shipment to a fleet driver, or take it back (driverId empty). */
shipments.patch('/:id/assign', can('Shipments', 'edit'), async (req, res) => {
  const { driverId } = parse(z.object({ driverId: opt(str()) }), req.body, { updating: true });
  await tx(async (c) => assignDriver(c, await lock(c, 'shipments', req.params.id), driverId ?? null));
  res.json(await detail(req.params.id));
});

shipments.patch('/:id/status', can('Shipments', 'edit'), async (req, res) => {
  const { status, reason } = parse(z.object({
    status: oneOf('Picked Up', 'In Transit', 'Out for Delivery', 'Delivered', 'Cancelled'), reason: opt(str(300)),
  }), req.body);
  await tx(async (c) => setStatus(c, await lock(c, 'shipments', req.params.id), status, { by: 'admin', reason }));
  res.json(await detail(req.params.id));
});

// ───────────── Customers ─────────────
export const customers = Router();

customers.get('/', can('Shipments', 'view'), async (req, res) => {
  res.json(await list(req.query, { view: 'customer_view', sort: 'created_at DESC', search: ['id', 'name', 'phone', 'email', 'company'], filters: ['status'] }));
});

customers.get('/:id', can('Shipments', 'view'), async (req, res) => {
  const c = await find(pool, 'customer_view', req.params.id);
  const wallet = await rows(pool, 'SELECT id, amount, kind, shipment_id, note, created_at FROM wallet_transactions WHERE customer_id = $1 ORDER BY created_at DESC, id DESC LIMIT 50', [c.id]);
  res.json({ ...c, walletTransactions: wallet });
});

customers.patch('/:id', can('Shipments', 'edit'), async (req, res) => {
  const { status } = parse(z.object({ status: oneOf('Active', 'Blocked') }), req.body);
  await tx(async (c) => {
    const row = await lock(c, 'customers', req.params.id);
    await update(c, 'customers', row.id, { status });
    if (status === 'Blocked') await c.query('DELETE FROM app_sessions WHERE customer_id = $1', [row.id]); // signs them out now
  });
  res.json(await find(pool, 'customer_view', req.params.id));
});

/** Credit (positive) or debit (negative) a customer's wallet, e.g. a goodwill refund. */
customers.post('/:id/wallet', can('Shipments', 'edit'), async (req, res) => {
  const { amount, note } = parse(z.object({ amount: int(-100000, 100000).refine((n) => n !== 0, 'Cannot be zero'), note: str(200) }), req.body);
  await tx(async (c) => {
    const row = await lock(c, 'customers', req.params.id);
    await moveWallet(c, row.id, amount, 'Adjustment', { note: `${note} (by ${req.user.name})` });
  });
  res.status(201).json(await find(pool, 'customer_view', req.params.id));
});

// ───────────── Driver payouts ─────────────
export const payouts = Router();

payouts.get('/', can('Shipments', 'view'), async (req, res) => {
  res.json(await list(req.query, { view: 'payout_view', sort: 'created_at DESC', dateColumn: 'created_at', search: ['id', 'driver_name', 'driver_id'], filters: ['status', 'driverId'] }));
});

payouts.patch('/:id', can('Shipments', 'edit'), async (req, res) => {
  const { status } = parse(z.object({ status: oneOf('Paid', 'Failed') }), req.body);
  await tx(async (c) => {
    const p = await lock(c, 'driver_payouts', req.params.id);
    if (p.status !== 'Processing') throw conflict(`This payout is already ${p.status}`);
    await update(c, 'driver_payouts', p.id, { status });
  });
  res.json(await find(pool, 'payout_view', req.params.id));
});
