import { insert, one, update } from '../db.js';
import { badRequest, conflict } from './errors.js';

export const FLOW = ['Pending', 'Picked Up', 'In Transit', 'Out for Delivery', 'Delivered'];
export const NOTE = {
  Pending: 'Order placed',
  'Picked Up': 'Picked up from sender',
  'In Transit': 'At sorting hub',
  'Out for Delivery': 'With delivery partner',
  Delivered: 'Delivered to receiver',
};
const ICON = { 'Picked Up': 'cube-outline', 'In Transit': 'bus-outline', 'Out for Delivery': 'bicycle-outline', Delivered: 'checkmark-circle-outline' };
const CANCELLABLE = ['Pending', 'Picked Up'];

export const addEvent = (c, shipmentId, status, note) =>
  c.query('INSERT INTO shipment_events (shipment_id, status, note) VALUES ($1, $2, $3)', [shipmentId, status, note]);

export const notifyCustomer = (c, customerId, { title, body, icon, shipmentId }) =>
  c.query('INSERT INTO app_notifications (customer_id, title, body, icon, shipment_id) VALUES ($1, $2, $3, $4, $5)',
    [customerId, title, body, icon ?? 'notifications-outline', shipmentId ?? null]);

/** Money in or out of a customer's wallet, with its line in the history. Refuses to go below zero. */
export async function moveWallet(c, customerId, amount, kind, { shipmentId, note } = {}) {
  const row = await one(c, 'UPDATE customers SET wallet = wallet + $2, updated_at = now() WHERE id = $1 AND wallet + $2 >= 0 RETURNING wallet', [customerId, amount]);
  if (!row) throw conflict('Insufficient wallet balance. Choose another method or add money.');
  await insert(c, 'wallet_transactions', { customerId, amount, kind, shipmentId, note });
  return row.wallet;
}

/**
 * Moves a locked shipment forward (steps it skips are added to the timeline too) or cancels it.
 * `by` says who did it: 'customer', 'driver' or 'admin'.
 */
export async function setStatus(c, s, next, { by, reason } = {}) {
  if (next === s.status) return s;
  if (next === 'Cancelled') {
    if (!CANCELLABLE.includes(s.status) && by !== 'admin') throw conflict(`A shipment that is ${s.status} can no longer be cancelled`);
    if (['Delivered', 'Cancelled'].includes(s.status)) throw conflict(`This shipment is already ${s.status}`);
    const note = reason || (by === 'customer' ? 'Cancelled by customer' : 'Cancelled by LogiX support');
    const row = await update(c, 'shipments', s.id, { status: 'Cancelled', eta: '—', cancelReason: note });
    await addEvent(c, s.id, 'Cancelled', note);
    if (s.paymentMethod === 'Wallet') await moveWallet(c, s.customerId, s.price, 'Refund', { shipmentId: s.id, note: `Refund · ${s.id}` });
    await notifyCustomer(c, s.customerId, {
      title: 'Shipment cancelled',
      body: `${s.id} was cancelled.${s.paymentMethod === 'Wallet' ? ' The amount was refunded to your wallet.' : ''}`,
      icon: 'close-circle-outline', shipmentId: s.id,
    });
    return row;
  }

  const from = FLOW.indexOf(s.status);
  const to = FLOW.indexOf(next);
  if (from < 0) throw conflict(`This shipment is already ${s.status}`);
  if (to <= from) throw badRequest(`${s.id} is already ${s.status}`);
  if (!s.driverId) throw conflict('Assign a driver first');

  const changes = { status: next };
  if (next === 'Delivered') Object.assign(changes, { deliveredAt: new Date(), eta: 'Delivered' });
  else if (next === 'Out for Delivery') changes.eta = 'In 25 min';
  const row = await update(c, 'shipments', s.id, changes);
  for (const step of FLOW.slice(from + 1, to + 1)) await addEvent(c, s.id, step, NOTE[step]);

  await notifyCustomer(c, s.customerId, {
    title: next,
    body: next === 'Delivered' ? `${s.id} was delivered to ${s.dropoff.name}.` : `${s.id} is now "${next}".`,
    icon: ICON[next], shipmentId: s.id,
  });
  if (next === 'Delivered') await refreshDriverRating(c, s.driverId);
  return row;
}

/** Puts a driver on a pending shipment, or takes them off it (driverId null). */
export async function assignDriver(c, s, driverId) {
  if (s.status !== 'Pending') throw conflict(`${s.id} is ${s.status}, its driver can no longer change`);
  if (!driverId) {
    await update(c, 'shipments', s.id, { driverId: null, acceptedAt: null });
    return;
  }
  const d = await one(c, 'SELECT id, name, status FROM drivers WHERE id = $1', [driverId]);
  if (!d) throw badRequest(`Driver ${driverId} does not exist`);
  if (d.status === 'Suspended') throw conflict(`${d.name} is suspended`);
  const busy = await one(c, `SELECT id FROM shipments WHERE driver_id = $1 AND id <> $2 AND status IN ('Pending','Picked Up','In Transit','Out for Delivery')`, [d.id, s.id]);
  if (busy) throw conflict(`${d.name} is already on shipment ${busy.id}`);
  await update(c, 'shipments', s.id, { driverId: d.id, acceptedAt: new Date() });
  await notifyCustomer(c, s.customerId, {
    title: 'Driver assigned', body: `${d.name} will pick up ${s.id}.`, icon: 'person-outline', shipmentId: s.id,
  });
}

/** A driver's rating is the average of the stars customers gave, once there are any. */
export async function refreshDriverRating(c, driverId) {
  if (!driverId) return;
  await c.query(`UPDATE drivers SET rating = sub.avg, updated_at = now()
    FROM (SELECT round(avg(rating)::numeric, 1) AS avg FROM shipments WHERE driver_id = $1 AND rating IS NOT NULL) sub
    WHERE id = $1 AND sub.avg IS NOT NULL`, [driverId]);
}

export const ACTIVE = ['Pending', 'Picked Up', 'In Transit', 'Out for Delivery'];
