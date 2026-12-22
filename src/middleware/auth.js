import { one, pool } from '../db.js';
import { forbidden, HttpError } from '../lib/errors.js';
import { hashToken } from '../lib/tokens.js';

export const COOKIE = 'fleetflow_session';
export const MODULES = ['Dashboard', 'Vehicles', 'Drivers', 'Trips', 'Dispatch', 'Routes', 'Tracking', 'Fuel', 'Maintenance', 'Expenses', 'Invoices', 'Payments', 'Reports', 'Users', 'Settings', 'Shipments'];
export const ACTIONS = ['view', 'create', 'edit', 'delete'];

function readToken(req) {
  const [scheme, value] = (req.get('authorization') ?? '').split(' ');
  if (scheme === 'Bearer' && value) return value;
  return req.get('cookie')?.split(';').map((s) => s.trim()).find((s) => s.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
}

/** The session is checked in the database every time, so revoking access is immediate. */
export async function requireAuth(req, _res, next) {
  const token = readToken(req);
  const user = token && (await one(pool, `
    SELECT u.id, u.name, u.email, u.phone, u.designation, u.status, r.id AS role_id, r.name AS role, r.is_system, r.permissions, s.id AS session_id, s.last_seen_at
    FROM sessions s JOIN users u ON u.id = s.user_id JOIN roles r ON r.id = u.role_id
    WHERE s.token_hash = $1 AND s.expires_at > now() AND u.status = 'Active'`, [hashToken(token)]));
  if (!user) throw new HttpError(401, 'Please sign in');
  if (Date.now() - user.lastSeenAt > 60_000) await pool.query('UPDATE sessions SET last_seen_at = now() WHERE id = $1', [user.sessionId]);
  req.user = user;
  next();
}

export const allowed = (user, module, action = 'view') => user.isSystem || (user.permissions[module] ?? []).includes(action);
export const assertCan = (user, module, action) => {
  if (!allowed(user, module, action)) throw forbidden(`You do not have permission to ${action} ${module.toLowerCase()}`);
};
export const can = (module, action) => (req, _res, next) => { assertCan(req.user, module, action); next(); };
