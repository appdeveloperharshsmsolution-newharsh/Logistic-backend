import { Router } from 'express';
import { insert, one, pool, rows, tx, update } from '../db.js';
import { allowed, can } from '../middleware/auth.js';
import { find, list, lock } from '../lib/crud.js';
import { removeDocuments } from '../lib/files.js';
import { badRequest, conflict } from '../lib/errors.js';
import { sendMail } from '../lib/mailer.js';
import { getSettings, notify, rupees } from '../lib/notify.js';
import { assertNext } from '../lib/trip-logic.js';
import { bool, date, email, num, oneOf, opt, parse, str, z } from '../lib/validate.js';

// ───────────── Invoices ─────────────
const item = z.object({ description: str(500), qty: num(0.01), rate: num() });
const invoiceSchema = z.object({
  customer: str(), customerEmail: email, gstin: opt(str(20)), tripId: opt(str()), issueDate: date, dueDate: date,
  items: z.preprocess((v) => { // the form sends items as a JSON string
    if (typeof v !== 'string') return v;
    try { return JSON.parse(v); } catch { return v; }
  }, z.array(item).min(1, 'Add at least one item').max(200)),
  taxPct: num(0, 100).optional(), discount: num().optional(), notes: opt(str(2000)), terms: opt(str(2000)), send: bool.optional(),
});

async function saveItems(c, id, items) {
  await c.query('DELETE FROM invoice_items WHERE invoice_id = $1', [id]);
  for (const [position, i] of items.entries()) await insert(c, 'invoice_items', { invoiceId: id, position, ...i });
}
function checkDates({ issueDate, dueDate }) {
  if (dueDate < issueDate) throw badRequest('Due date is before the issue date', { fields: { dueDate: 'Before the issue date' } });
}
async function checkDiscount(c, id) {
  const inv = await find(c, 'invoice_view', id);
  if (inv.discount > inv.subtotal) throw badRequest('Discount is larger than the subtotal', { fields: { discount: 'Larger than the subtotal' } });
}
async function mailInvoice(id) {
  const inv = await find(pool, 'invoice_view', id);
  const company = await getSettings('company');
  const lines = inv.items.map((i) => `  ${i.description}: ${i.qty} x ${i.rate} = ${i.qty * i.rate}`).join('\n');
  return sendMail(inv.customerEmail, `Invoice ${inv.id} from ${company.name}`,
    `Dear ${inv.customer},\n\nInvoice ${inv.id}, due ${inv.dueDate}.\n\n${lines}\n\nSubtotal: ${inv.subtotal}\nDiscount: ${inv.discount}\nGST (${inv.taxPct}%): ${inv.tax}\nTotal: ${inv.total}\n\n${inv.terms ?? ''}\n${inv.notes ?? ''}\n\n${company.name}`);
}

export const invoices = Router();
invoices.get('/', can('Invoices', 'view'), async (req, res) => res.json(await list(req.query, {
  view: 'invoice_view', sort: 'issue_date DESC', dateColumn: 'issue_date',
  search: ['id', 'customer', 'customer_email', 'trip_id'], filters: ['status', 'customer', 'tripId'],
})));
invoices.get('/:id', can('Invoices', 'view'), async (req, res) => {
  const inv = await find(pool, 'invoice_view', req.params.id);
  if (allowed(req.user, 'Payments')) inv.payments = await rows(pool, 'SELECT * FROM payment_view WHERE invoice_id = $1 ORDER BY date DESC, id DESC', [inv.id]);
  res.json(inv);
});
invoices.post('/', can('Invoices', 'create'), async (req, res) => {
  const { items, send, ...data } = parse(invoiceSchema, req.body);
  checkDates(data);
  const id = await tx(async (c) => {
    const { invPrefix, gst } = await getSettings('general', c);
    const { n } = await one(c, `SELECT nextval('invoice_seq') AS n`);
    const row = await insert(c, 'invoices', { taxPct: gst, ...data, id: `${invPrefix}${n}`, sentAt: send ? new Date() : undefined });
    await saveItems(c, row.id, items);
    await checkDiscount(c, row.id);
    return row.id;
  });
  const emailSent = send ? await mailInvoice(id) : false;
  res.status(201).json({ ...(await find(pool, 'invoice_view', id)), emailSent });
});
const saveInvoice = async (req, res) => {
  const { items, send: _ignored, ...data } = parse(invoiceSchema, req.body, { updating: true });
  await tx(async (c) => {
    const inv = await lock(c, 'invoices', req.params.id);
    if (inv.sentAt) throw conflict('Only draft invoices can be edited');
    checkDates({ ...inv, ...data });
    await update(c, 'invoices', inv.id, data);
    if (items) await saveItems(c, inv.id, items);
    await checkDiscount(c, inv.id);
  });
  res.json(await find(pool, 'invoice_view', req.params.id));
};
invoices.put('/:id', can('Invoices', 'edit'), saveInvoice);
invoices.patch('/:id', can('Invoices', 'edit'), saveInvoice);
invoices.post('/:id/send', can('Invoices', 'edit'), async (req, res) => { // calling it again re-sends the email
  await tx(async (c) => {
    const inv = await lock(c, 'invoices', req.params.id);
    if (!inv.sentAt) await update(c, 'invoices', inv.id, { sentAt: new Date() });
  });
  const emailSent = await mailInvoice(req.params.id);
  res.json({ ...(await find(pool, 'invoice_view', req.params.id)), emailSent });
});
invoices.delete('/:id', can('Invoices', 'delete'), async (req, res) => {
  const cleanup = await tx(async (c) => {
    const inv = await lock(c, 'invoices', req.params.id);
    if (inv.sentAt) throw conflict('Only draft invoices can be deleted');
    await c.query('DELETE FROM invoices WHERE id = $1', [inv.id]);
    return removeDocuments(c, 'invoices', inv.id);
  });
  await cleanup();
  res.status(204).end();
});

// ───────────── Payments ─────────────
const PAYMENT_NEXT = { Pending: ['Completed', 'Failed'], Failed: ['Pending'], Completed: ['Refunded'], Refunded: [] };

/** Locking the invoice stops two payments from together exceeding the balance. */
async function assertFits(c, invoiceId, amount) {
  await lock(c, 'invoices', invoiceId);
  const inv = await find(c, 'invoice_view', invoiceId);
  if (inv.status === 'Draft') throw conflict('Send the invoice before recording a payment');
  if (amount > inv.balance) throw conflict(`Only ${rupees(inv.balance)} is still due on ${invoiceId}`);
}
const received = (c, p) => notify(c, {
  type: 'success', module: 'Payments', toggle: 'n_payment', link: `/payments/${p.id}`,
  title: 'Payment received', message: `${rupees(p.amount)} received for ${p.invoiceId}.`,
});

export const payments = Router();
payments.get('/', can('Payments', 'view'), async (req, res) => res.json(await list(req.query, {
  view: 'payment_view', sort: 'date DESC', dateColumn: 'date',
  search: ['id', 'invoice_id', 'customer', 'reference'], filters: ['status', 'method', 'invoiceId'],
})));
payments.get('/:id', can('Payments', 'view'), async (req, res) => {
  const p = await find(pool, 'payment_view', req.params.id);
  p.invoice = await one(pool, 'SELECT id, status, total, paid, balance FROM invoice_view WHERE id = $1', [p.invoiceId]);
  res.json(p);
});
payments.post('/', can('Payments', 'create'), async (req, res) => {
  const data = parse(z.object({
    invoiceId: str(), amount: num(0.01), date: date.optional(), method: oneOf('NEFT', 'RTGS', 'UPI', 'Cheque', 'Cash', 'Card'),
    reference: opt(str(100)), status: oneOf('Completed', 'Pending').optional(),
  }), req.body);
  const id = await tx(async (c) => {
    await assertFits(c, data.invoiceId, data.amount);
    const p = await insert(c, 'payments', data);
    if (p.status === 'Completed') await received(c, p);
    return p.id;
  });
  res.status(201).json(await find(pool, 'payment_view', id));
});
payments.patch('/:id/status', can('Payments', 'edit'), async (req, res) => {
  const { status } = parse(z.object({ status: oneOf('Completed', 'Pending', 'Failed', 'Refunded') }), req.body);
  await tx(async (c) => {
    const { invoiceId } = await find(c, 'payments', req.params.id);
    await lock(c, 'invoices', invoiceId);
    const p = await lock(c, 'payments', req.params.id);
    assertNext(PAYMENT_NEXT, p.status, status);
    if (status === 'Completed') await assertFits(c, invoiceId, p.amount);
    await update(c, 'payments', p.id, { status });
    if (status === 'Completed') await received(c, p);
  });
  res.json(await find(pool, 'payment_view', req.params.id));
});
