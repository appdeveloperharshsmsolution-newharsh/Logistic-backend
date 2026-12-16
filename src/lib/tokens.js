import crypto from 'node:crypto';
import { config } from '../config.js';

export const newToken = () => crypto.randomBytes(32).toString('base64url');
export const hashToken = (t) => crypto.createHash('sha256').update(t).digest('hex');

/** Creates a single-use "set your password" link; any older link stops working. */
export async function passwordLink(c, userId, hours) {
  const token = newToken();
  await c.query('DELETE FROM password_tokens WHERE user_id = $1 OR expires_at < now()', [userId]);
  await c.query(`INSERT INTO password_tokens VALUES ($1, $2, now() + make_interval(hours => $3))`, [hashToken(token), userId, hours]);
  return `${config.frontendUrls[0]}/reset-password?token=${token}`;
}
