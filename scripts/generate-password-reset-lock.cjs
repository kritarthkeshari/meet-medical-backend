#!/usr/bin/env node
const path = require('node:path');
const fs = require('node:fs');
const readline = require('node:readline/promises');
const { hashUnlockPassword } = require('../src/utils/admin-password-lock');
function updateLockEnv(existing, hash) {
  const line = `ADMIN_PASSWORD_RESET_LOCK_HASH='${hash}'`;
  return /^ADMIN_PASSWORD_RESET_LOCK_HASH=.*$/m.test(existing)
    ? existing.replace(/^ADMIN_PASSWORD_RESET_LOCK_HASH=.*$/m, () => line)
    : existing + (existing.endsWith('\n') || !existing ? '' : '\n') + line + '\n';
}
async function main() {
  if (!process.stdin.isTTY) throw new Error('Run this interactively in the backend terminal.');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    // Deliberately visible, with no composition or minimum-length policy.
    const password = await rl.question('Set password-reset unlock password (visible while typing): ');
    if (!password.length) throw new Error('Enter a non-empty unlock password.');
    const hash = hashUnlockPassword(password);
    const line = `ADMIN_PASSWORD_RESET_LOCK_HASH='${hash}'`;
    if (process.argv.includes('--write')) {
      const target = path.join(__dirname, '../.env');
      const existing = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : '';
      const updated = updateLockEnv(existing, hash);
      fs.writeFileSync(target, updated, { mode: 0o600 });
      fs.chmodSync(target, 0o600);
      console.log('Updated backend .env. Restart the backend process to activate the unlock password.');
    } else {
      console.log('\nAdd this line to the backend .env, then restart the backend:\n');
      console.log(line);
    }
  } finally { rl.close(); }
}
module.exports = { updateLockEnv };
if (require.main === module) main().catch((e) => { console.error(e.message); process.exitCode = 1; });
