import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { rateLimit } from 'express-rate-limit';
import { config } from '../config.js';
import { one, pool, rows, tx, update } from '../db.js';
import { COOKIE, requireAuth } from '../middleware/auth.js';
import { badRequest, HttpError, notFound } from '../lib/errors.js';
import { sendMail } from '../lib/mailer.js';
import { hashToken, newToken, passwordLink } from '../lib/tokens.js';
import { bool, email, opt, parse, password, str, z } from '../lib/validate.js';

export const auth = Router();

const limit = (max, extra) => rateLimit({
  windowMs: 15 * 60_000, limit: max, standardHeaders: 'draft-8', legacyHeaders: false, message: { error: 'Too many attempts. Try again in 15 minutes.' }, ...extra,
});
const cookie = { httpOnly: true, sameSite: 'lax', secure: config.production, path: '/' };
const DUMMY_HASH = bcrypt.hashSync('no-such-user', 12);
const publicUser = ({ id, name, email: e, phone, designation, role, permissions }) => ({ id, name, email: e, phone, designation, role, permissions });

auth.post('/login', limit(10, { skipSuccessfulRequests: true }), async (req, res) => {
  const body = parse(z.object({ email, password: z.string().max(200), remember: bool.optional() }), req.body);
  const user = await one(pool, 'SELECT u.*, r.name AS role, r.permissions FROM users u JOIN roles r ON r.id = u.role_id WHERE lower(u.email) = $1', [body.email]);
  // Always compare, so response time does not reveal which emails exist.
  const ok = await bcrypt.compare(body.password, user?.passwordHash ?? DUMMY_HASH);
  if (!ok || !user?.passwordHash) throw new HttpError(401, 'Incorrect email or password');
  if (user.status !== 'Active') throw new HttpError(403, 'This account is inactive. Contact your administrator.');
  if (user.mustReset) throw new HttpError(403, 'You need to set a new password. Use "Forgot password" to get a link.', { code: 'PASSWORD_RESET_REQUIRED' });

  const token = newToken();
  const hours = body.remember ? 24 * 30 : 12;
  await pool.query('DELETE FROM sessions WHERE user_id = $1 AND expires_at < now()', [user.id]);
  await pool.query('INSERT INTO sessions (user_id, token_hash, user_agent, ip, expires_at) VALUES ($1,$2,$3,$4, now() + make_interval(hours => $5))',
    [user.id, hashToken(token), req.get('user-agent')?.slice(0, 300), req.ip, hours]);
  await pool.query('UPDATE users SET last_login = now() WHERE id = $1', [user.id]);
  res.cookie(COOKIE, token, { ...cookie, ...(body.remember && { maxAge: hours * 3600_000 }) });
  res.json({ user: publicUser(user), token });
});

auth.post('/forgot-password', limit(5), async (req, res) => {
  const body = parse(z.object({ email }), req.body);
  res.json({ message: 'If that email has an account, a reset link is on its way.' }); // same answer either way
  try {
    const user = await one(pool, `SELECT id, name, email FROM users WHERE lower(email) = $1 AND status = 'Active'`, [body.email]);
    if (!user) return;
    const link = await tx((c) => passwordLink(c, user.id, 1));
    await sendMail(user.email, 'Reset your password', `Hi ${user.name},\n\nSet a new password here (valid for 1 hour):\n${link}\n\nIf you did not ask for this, ignore this email.`);
  } catch (e) {
    console.error('Password reset failed:', e);
  }
});

/** Used for both password resets and accepting an invitation. */
auth.post('/reset-password', limit(10), async (req, res) => {
  const body = parse(z.object({ token: str(), password }), req.body);
  const passwordHash = await bcrypt.hash(body.password, 12);
  await tx(async (c) => {
    const t = await one(c, 'DELETE FROM password_tokens WHERE token_hash = $1 AND expires_at > now() RETURNING user_id', [hashToken(body.token)]);
    if (!t) throw badRequest('This link is invalid or has expired. Request a new one.');
    await update(c, 'users', t.userId, { passwordHash, mustReset: false });
    await c.query('DELETE FROM sessions WHERE user_id = $1', [t.userId]);
  });
  res.json({ message: 'Password updated. You can sign in now.' });
});

// ───────────── Signed-in user ─────────────
auth.use(requireAuth);

auth.post('/logout', async (req, res) => {
  await pool.query('DELETE FROM sessions WHERE id = $1', [req.user.sessionId]);
  res.clearCookie(COOKIE, cookie).status(204).end();
});
auth.get('/me', (req, res) => res.json(publicUser(req.user)));
auth.put('/me', async (req, res) => {
  const data = parse(z.object({ name: str(), email, phone: opt(str(30)), designation: opt(str()) }), req.body, { updating: true });
  const user = await update(pool, 'users', req.user.id, data);
  res.json(publicUser({ ...req.user, ...user }));
});
auth.put('/me/password', limit(10, { skipSuccessfulRequests: true }), async (req, res) => {
  const body = parse(z.object({ current: z.string().max(200), next: password }), req.body);
  const { passwordHash } = await one(pool, 'SELECT password_hash FROM users WHERE id = $1', [req.user.id]);
  if (!(await bcrypt.compare(body.current, passwordHash))) throw badRequest('Current password is incorrect', { fields: { current: 'Incorrect' } });
  await update(pool, 'users', req.user.id, { passwordHash: await bcrypt.hash(body.next, 12) });
  await pool.query('DELETE FROM sessions WHERE user_id = $1 AND id <> $2', [req.user.id, req.user.sessionId]);
  res.json({ message: 'Password changed. Other devices have been signed out.' });
});

auth.get('/sessions', async (req, res) => {
  res.json({ data: await rows(pool, `SELECT id, user_agent, ip, created_at, last_seen_at, id = $2 AS current FROM sessions
    WHERE user_id = $1 AND expires_at > now() ORDER BY current DESC, last_seen_at DESC`, [req.user.id, req.user.sessionId]) });
});
auth.delete('/sessions', async (req, res) => { // everywhere except this device
  await pool.query('DELETE FROM sessions WHERE user_id = $1 AND id <> $2', [req.user.id, req.user.sessionId]);
  res.status(204).end();
});
auth.delete('/sessions/:id', async (req, res) => {
  const { rowCount } = await pool.query('DELETE FROM sessions WHERE id = $1 AND user_id = $2', [req.params.id, req.user.id]);
  if (!rowCount) throw notFound('Session not found');
  res.status(204).end();
});
