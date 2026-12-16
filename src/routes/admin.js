import { Router } from 'express';
import { insert, one, pool, rows, tx, update } from '../db.js';
import { ACTIONS, allowed, can, MODULES } from '../middleware/auth.js';
import { find, list, lock } from '../lib/crud.js';
import { removeDocuments } from '../lib/files.js';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { sendMail } from '../lib/mailer.js';
import { getSettings, notify } from '../lib/notify.js';
import { passwordLink } from '../lib/tokens.js';
import { bool, email, int, num, oneOf, opt, parse, str, z } from '../lib/validate.js';

// ───────────── Users ─────────────
const USERS = 'user_view';
const getUser = (id) => find(pool, USERS, id);

const userSchema = z.object({
  name: str(), email, phone: opt(str(30)), designation: opt(str()), role: str(), status: oneOf('Active', 'Inactive').optional(),
  sendInvite: bool.optional(), forceReset: bool.optional(),
});

/** Nobody can hand out, or take over, a role with more power than their own. */
function assertRoleWithin(actor, role) {
  if (actor.isSystem) return;
  const within = !role.isSystem && Object.entries(role.permissions).every(([m, actions]) => actions.every((a) => allowed(actor, m, a)));
  if (!within) throw forbidden(`You cannot manage users with the ${role.name} role`);
}
async function roleByName(c, actor, name) {
  const role = await one(c, 'SELECT * FROM roles WHERE name = $1', [name]);
  if (!role) throw badRequest(`Role "${name}" does not exist`, { fields: { role: 'Unknown role' } });
  assertRoleWithin(actor, role);
  return role;
}
async function lockUser(c, actor, id) {
  await c.query('SELECT 1 FROM roles WHERE is_system FOR UPDATE'); // one change at a time, for the last-admin check
  const user = await lock(c, 'users', id);
  assertRoleWithin(actor, await one(c, 'SELECT * FROM roles WHERE id = $1', [user.roleId]));
  return user;
}
async function assertAdminLeft(c) {
  const { rowCount } = await c.query(`SELECT 1 FROM users u JOIN roles r ON r.id = u.role_id WHERE r.is_system AND u.status = 'Active' LIMIT 1`);
  if (!rowCount) throw conflict('There must be at least one active Super Admin');
}
const sendInvite = async (user) => {
  const link = await tx((c) => passwordLink(c, user.id, 72));
  return sendMail(user.email, 'You have been invited to FleetFlow', `Hi ${user.name},\n\nSet your password to activate your account (valid for 3 days):\n${link}`);
};

export const users = Router();
users.get('/', can('Users', 'view'), async (req, res) => res.json(await list(req.query, {
  view: USERS, sort: 'name', search: ['id', 'name', 'email', 'phone', 'role'], filters: ['role', 'status'],
})));
users.get('/:id', can('Users', 'view'), async (req, res) => res.json(await getUser(req.params.id)));
users.post('/', can('Users', 'create'), async (req, res) => {
  const { role, sendInvite: invite = true, forceReset: _f, ...data } = parse(userSchema, req.body);
  const user = await tx(async (c) => {
    const r = await roleByName(c, req.user, role);
    const row = await insert(c, 'users', { ...data, roleId: r.id });
    await notify(c, { type: 'info', module: 'Users', link: '/users', title: 'New user added', message: `${row.name} was added as ${r.name}.` });
    return row;
  });
  const inviteSent = invite ? await sendInvite(user) : false;
  res.status(201).json({ ...(await getUser(user.id)), inviteSent });
});
users.post('/:id/invite', can('Users', 'edit'), async (req, res) => {
  const user = await tx((c) => lockUser(c, req.user, req.params.id));
  if (user.passwordHash) throw conflict('This user has already set a password');
  res.json({ inviteSent: await sendInvite(user) });
});
const saveUser = async (req, res) => {
  const { role, forceReset, sendInvite: _s, ...data } = parse(userSchema, req.body, { updating: true });
  const user = await tx(async (c) => {
    const old = await lockUser(c, req.user, req.params.id);
    if (old.id === req.user.id && data.status === 'Inactive') throw conflict('You cannot deactivate your own account');
    if (role) data.roleId = (await roleByName(c, req.user, role)).id;
    if (forceReset) data.mustReset = true;
    const row = await update(c, 'users', old.id, data);
    await assertAdminLeft(c);
    if (forceReset || data.status === 'Inactive') await c.query('DELETE FROM sessions WHERE user_id = $1', [old.id]);
    return row;
  });
  if (forceReset) {
    const link = await tx((c) => passwordLink(c, user.id, 72));
    await sendMail(user.email, 'Set a new password', `Hi ${user.name},\n\nAn administrator asked you to set a new password (valid for 3 days):\n${link}`);
  }
  res.json(await getUser(user.id));
};
users.put('/:id', can('Users', 'edit'), saveUser);
users.patch('/:id', can('Users', 'edit'), saveUser);
users.delete('/:id', can('Users', 'delete'), async (req, res) => {
  if (req.params.id === req.user.id) throw conflict('You cannot delete your own account');
  const cleanup = await tx(async (c) => {
    const user = await lockUser(c, req.user, req.params.id);
    await c.query('DELETE FROM users WHERE id = $1', [user.id]);
    await assertAdminLeft(c);
    return removeDocuments(c, 'users', user.id);
  });
  await cleanup();
  res.status(204).end();
});

// ───────────── Roles ─────────────
const ROLES = 'role_view';
const superAdminOnly = (req, _res, next) => {
  if (!req.user.isSystem) throw forbidden('Only a Super Admin can change roles');
  next();
};
const roleSchema = z.object({
  name: str(60), description: opt(str(500)),
  permissions: z.partialRecord(z.enum(MODULES), z.array(z.enum(ACTIONS))).transform((p) =>
    // any write implies view
    Object.fromEntries(Object.entries(p).map(([m, a]) => [m, ACTIONS.filter((x) => a.includes(x) || (x === 'view' && a.length))]))).optional(),
});
export const roles = Router();
roles.get('/', can('Users', 'view'), async (_req, res) => res.json({ data: await rows(pool, `SELECT * FROM ${ROLES} ORDER BY created_at, id`), modules: MODULES, actions: ACTIONS }));
roles.get('/:id', can('Users', 'view'), async (req, res) => res.json(await find(pool, ROLES, req.params.id)));
roles.post('/', superAdminOnly, async (req, res) => {
  const row = await insert(pool, 'roles', parse(roleSchema, req.body));
  res.status(201).json(await find(pool, ROLES, row.id));
});
const saveRole = async (req, res) => {
  const data = parse(roleSchema, req.body, { updating: true });
  if (data.description === null) data.description = '';
  await tx(async (c) => {
    const role = await lock(c, 'roles', req.params.id);
    if (role.isSystem) throw conflict('Super Admin always has full access and cannot be edited');
    await update(c, 'roles', role.id, data);
  });
  res.json(await find(pool, ROLES, req.params.id));
};
roles.put('/:id', superAdminOnly, saveRole);
roles.patch('/:id', superAdminOnly, saveRole);
roles.delete('/:id', superAdminOnly, async (req, res) => {
  await tx(async (c) => {
    const role = await lock(c, 'roles', req.params.id);
    if (role.isSystem) throw conflict('Super Admin cannot be deleted');
    const { rowCount } = await c.query('SELECT 1 FROM users WHERE role_id = $1 LIMIT 1', [role.id]);
    if (rowCount) throw conflict('Move the users on this role to another role first');
    await c.query('DELETE FROM roles WHERE id = $1', [role.id]);
  });
  res.status(204).end();
});

// ───────────── Settings ─────────────
const settingSchemas = {
  company: z.object({
    name: str(), brand: opt(str()), gstin: opt(str(20)), pan: opt(str(20)), cin: opt(str(30)), type: opt(str()),
    email: opt(email), phone: opt(str(30)), website: opt(z.url({ protocol: /^https?$/ })), support: opt(str(30)), address: opt(str(500)),
    bank: opt(str()), account: opt(str(40)), ifsc: opt(str(20)), upi: opt(str(60)),
  }),
  general: z.object({
    currency: oneOf('INR', 'USD', 'AED'), timezone: oneOf('Asia/Kolkata', 'Asia/Dubai', 'UTC', 'Europe/London'),
    dateFormat: oneOf('DD MMM YYYY', 'DD/MM/YYYY', 'MM/DD/YYYY', 'YYYY-MM-DD'), language: oneOf('English', 'Hindi', 'Marathi'),
    distance: oneOf('Kilometers', 'Miles'), fuelUnit: oneOf('Liters', 'Gallons'),
    gst: num(0, 100), invPrefix: z.string().regex(/^[A-Za-z0-9-]{1,20}$/, 'Letters, numbers and dashes only'),
    terms: int(0, 365), delay: int(0, 10080), expiry: int(0, 365), gps: int(5, 3600),
    n_delay: bool, n_expiry: bool, n_maint: bool, n_payment: bool, n_expense: bool, n_digest: bool, n_sms: bool,
  }),
};
const settingKey = (req) => {
  if (!Object.hasOwn(settingSchemas, req.params.key)) throw notFound('Unknown settings group');
  return req.params.key;
};
export const settings = Router();
// Any signed-in user may read these: invoices print the company details, every page needs the currency.
settings.get('/:key', async (req, res) => res.json(await getSettings(settingKey(req))));
settings.put('/:key', can('Settings', 'edit'), async (req, res) => {
  const key = settingKey(req);
  const data = parse(settingSchemas[key], req.body, { updating: true });
  await pool.query('UPDATE settings SET value = value || $2::jsonb, updated_at = now() WHERE key = $1', [key, JSON.stringify(data)]);
  res.json(await getSettings(key));
});

// ───────────── Notifications ─────────────
const MINE = `notifications n LEFT JOIN notification_state s ON s.notification_id = n.id AND s.user_id = $1
  WHERE n.module = ANY($2) AND s.dismissed IS NOT TRUE`;
const mine = (req) => [req.user.id, MODULES.filter((m) => allowed(req.user, m))];

export function timeAgo(d) {
  const min = Math.floor((Date.now() - d) / 60_000);
  if (min < 1) return 'Just now';
  if (min < 60) return `${min} min ago`;
  if (min < 1440) return `${Math.floor(min / 60)} hour${min < 120 ? '' : 's'} ago`;
  return min < 2880 ? 'Yesterday' : `${Math.floor(min / 1440)} days ago`;
}
export async function myNotifications(req, { types, limit = 100 } = {}) {
  const data = await rows(pool, `SELECT n.id, n.title, n.message, n.type, n.link, n.created_at, s.user_id IS NOT NULL AS read
    FROM ${MINE} AND ($3::text[] IS NULL OR n.type = ANY($3)) ORDER BY n.created_at DESC, n.id DESC LIMIT $4`, [...mine(req), types ?? null, limit]);
  return data.map((n) => ({ ...n, time: timeAgo(n.createdAt) }));
}
const mark = async (req, res, dismissed) => {
  const { rowCount } = await pool.query(`INSERT INTO notification_state SELECT n.id, $1, $3 FROM ${MINE} AND n.id = $4
    ON CONFLICT (notification_id, user_id) DO UPDATE SET dismissed = EXCLUDED.dismissed`, [...mine(req), dismissed, req.params.id]);
  if (!rowCount) throw notFound('Notification not found');
  res.status(204).end();
};
export const notifications = Router();
notifications.get('/', async (req, res) => {
  const { unread } = await one(pool, `SELECT count(*) AS unread FROM ${MINE} AND s.user_id IS NULL`, mine(req));
  res.json({ data: await myNotifications(req), unread });
});
notifications.post('/read-all', async (req, res) => {
  await pool.query(`INSERT INTO notification_state SELECT n.id, $1, false FROM ${MINE} ON CONFLICT DO NOTHING`, mine(req));
  res.status(204).end();
});
notifications.patch('/:id/read', (req, res) => mark(req, res, false));
notifications.delete('/:id', (req, res) => mark(req, res, true)); // hides it for this user only
