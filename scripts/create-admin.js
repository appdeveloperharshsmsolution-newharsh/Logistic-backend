// Usage: npm run create-admin -- "Full Name" email@company.com
// Prints a link where the new Super Admin sets their own password.
import { one, pool, tx, insert } from '../src/db.js';
import { passwordLink } from '../src/lib/tokens.js';
import { email, str } from '../src/lib/validate.js';

try {
  const name = str().parse(process.argv[2]);
  const mail = email.parse(process.argv[3]);
  const link = await tx(async (c) => {
    const role = await one(c, 'SELECT id FROM roles WHERE is_system');
    const user = await insert(c, 'users', { name, email: mail, roleId: role.id });
    return passwordLink(c, user.id, 24);
  });
  console.log(`Super Admin created. Set the password here within 24 hours:\n${link}`);
} catch (e) {
  console.error(e.name === 'ZodError' ? 'Usage: npm run create-admin -- "Full Name" email@company.com' : `Failed: ${e.detail ?? e.message}`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
