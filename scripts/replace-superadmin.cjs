#!/usr/bin/env node
// Run interactively from the backend folder. No password arguments or logs.
const { Writable } = require('node:stream');
const readline = require('node:readline/promises');
const path = require('node:path');

function normalizePhone(value) {
  const phone = (value || '').trim().replace(/[\s()-]/g, '');
  if (!phone) return null;
  const digits = phone.replace(/^(?:\+91|91|0)(?=\d{10}$)/, '');
  if (!/^[6-9]\d{9}$/.test(digits)) throw new Error('Enter a valid Indian mobile number, or leave it blank.');
  return `+91${digits}`;
}

async function replaceSuperadmin(db, details, hashPassword = (password) => require('bcryptjs').hash(password, 12)) {
  const name = details.name.trim();
  const email = details.email.trim().toLowerCase();
  const oldEmail = details.oldEmail.trim().toLowerCase();
  const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (name.length < 2 || !emailPattern.test(email) || !emailPattern.test(oldEmail)) throw new Error('Enter a valid name and both email addresses.');
  if (email === oldEmail) throw new Error('The new account must use a different email from the old admin.');
  const password = details.password;
  if (typeof password !== 'string' || password.length < 12 || Buffer.byteLength(password, 'utf8') > 72 ||
      !/[a-z]/.test(password) || !/[A-Z]/.test(password) || !/\d/.test(password)) {
    throw new Error('Use 12-72 characters with uppercase, lowercase and a number.');
  }
  const phone = normalizePhone(details.phone);
  const passwordHash = await hashPassword(password);

  return db.$transaction(async (tx) => {
    const old = await tx.user.findFirst({ where: { email: { equals: oldEmail, mode: 'insensitive' }, role: 'ADMIN', status: 'ACTIVE' }, select: { id: true, email: true } });
    if (!old) throw new Error('No active superadmin matches the old email. Nothing was changed.');
    const ten = phone?.slice(-10);
    const conflict = await tx.user.findFirst({ where: { OR: [
      { email: { equals: email, mode: 'insensitive' } },
      ...(phone ? [{ phone: { in: [phone, `91${ten}`, `0${ten}`, ten] } }] : []),
    ] }, select: { id: true } });
    if (conflict) throw new Error('The new email or phone already belongs to an account. Nothing was changed.');
    const created = await tx.user.create({ data: { name, email, phone, passwordHash, role: 'ADMIN', status: 'ACTIVE', adminProfile: { create: { accessLevel: 3 } } }, select: { id: true, name: true, email: true } });
    await tx.user.update({ where: { id: old.id }, data: { status: 'INACTIVE' } });
    await tx.adminActivity.create({ data: { userId: created.id, type: 'ACTION', module: 'access', summary: `Created replacement superadmin; deactivated previous admin ${old.id}.` } });
    return { created, deactivatedEmail: old.email };
  }, { isolationLevel: 'Serializable' });
}

async function main() {
  if (!process.stdin.isTTY) throw new Error('Run this interactively in your backend terminal, not GitHub Actions.');
  require('dotenv').config({ path: path.join(__dirname, '../.env') });
  let hidden = false;
  const output = new Writable({ write(chunk, encoding, done) { if (!hidden) process.stdout.write(chunk, encoding); done(); } });
  const rl = readline.createInterface({ input: process.stdin, output, terminal: true, historySize: 0 });
  async function secret(prompt) {
    process.stdout.write(prompt);
    hidden = true;
    try { return await rl.question(''); }
    finally { hidden = false; process.stdout.write('\n'); }
  }
  let db;
  try {
    const oldEmail = await rl.question('Old superadmin email to deactivate: ');
    const name = await rl.question('New superadmin full name: ');
    const email = await rl.question('New superadmin email: ');
    const phone = await rl.question('New mobile number (optional; Enter to skip): ');
    const password = await secret('New password (12+ characters, upper/lowercase and number; hidden): ');
    if (password !== await secret('Confirm new password (hidden): ')) throw new Error('Passwords do not match. Nothing was changed.');
    rl.close();
    const { PrismaClient } = require('@prisma/client');
    db = new PrismaClient();
    const result = await replaceSuperadmin(db, { oldEmail, name, email, phone, password });
    console.log(`New superadmin created: ${result.created.email}`);
    console.log(`Old superadmin login deactivated: ${result.deactivatedEmail}`);
    console.log('Sign in using the new email and password. Account history is retained.');
  } finally { rl.close(); if (db) await db.$disconnect(); }
}

module.exports = { normalizePhone, replaceSuperadmin };
if (require.main === module) main().catch((error) => {
  // Do not print Prisma query details, which can contain a password hash.
  console.error(error.code ? `Replacement failed (${error.code}). No partial changes were committed.` : error.message);
  process.exitCode = 1;
});
