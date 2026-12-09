/**
 * Proves the admin can actually sign in, by calling the same AuthService.login
 * the API route calls — not by checking that a row exists.
 *
 * A user row with the right email proves nothing on its own: the password has
 * to verify against the stored bcrypt hash, the account has to be ACTIVE, and
 * the issued token has to carry the ADMIN role or the dashboard rejects it.
 */
import { AuthService } from '../src/modules/auth/auth.service';
import jwt from 'jsonwebtoken';
import config from '../src/config';

const EMAIL = 'admin@docnity.com';
const PASSWORD = 'admin123';

(async () => {
  const problems: string[] = [];

  // 1. Sign in by email, exactly as the admin dashboard does.
  const byEmail = await AuthService.login(EMAIL, PASSWORD).catch((e) => {
    problems.push(`login by email failed: ${e.message}`);
    return null;
  });

  if (byEmail) {
    console.log(`  login by email     OK   ${byEmail.user.name}  role=${byEmail.user.role}`);
    if (byEmail.user.role !== 'ADMIN') problems.push(`role is ${byEmail.user.role}, not ADMIN`);

    // 2. The token has to decode and carry the admin role.
    const decoded = jwt.verify(byEmail.token, config.JWT_SECRET) as { role?: string; userId?: string };
    console.log(`  token              OK   role=${decoded.role}`);
    if (decoded.role !== 'ADMIN') problems.push(`token role is ${decoded.role}`);
  }

  // 3. Phone still works — the seed keeps both as sign-in identifiers.
  const byPhone = await AuthService.login('9876543210', PASSWORD).catch(() => null);
  console.log(`  login by phone     ${byPhone ? 'OK' : 'FAILED'}`);
  if (!byPhone) problems.push('login by phone failed');

  // 4. A wrong password must be rejected, or the check above proves nothing.
  const wrong = await AuthService.login(EMAIL, 'not-the-password').catch(() => null);
  console.log(`  wrong password     ${wrong ? 'ACCEPTED (BAD)' : 'rejected, as it should be'}`);
  if (wrong) problems.push('a wrong password was accepted');

  console.log(problems.length ? `\nPROBLEMS:\n  - ${problems.join('\n  - ')}` : '\nAdmin sign-in verified.');
  process.exit(problems.length ? 1 : 0);
})();
