#!/usr/bin/env node
/**
 * Prints the MEDIA_GALLERY_PASSWORD_HASH line for the admin media gallery.
 *
 * The password is read from stdin rather than an argument, so it does not end up
 * in shell history or the process list:
 *
 *   node scripts/hash-media-gallery-password.cjs
 *
 * Put the printed line in the server's .env and restart the API. Changing it
 * ends every open unlock.
 */
const readline = require('readline');
const bcrypt = require('bcryptjs');

const MIN_LENGTH = 10;

const rl = readline.createInterface({ input: process.stdin, terminal: false });
process.stdout.write(`Gallery password (at least ${MIN_LENGTH} characters): `);
rl.once('line', async (line) => {
  rl.close();
  const password = line.trim();
  if (password.length < MIN_LENGTH) {
    console.error(`\nToo short: use at least ${MIN_LENGTH} characters.`);
    process.exit(1);
  }
  const hash = await bcrypt.hash(password, 12);
  console.log(`\n\nMEDIA_GALLERY_PASSWORD_HASH='${hash}'`);
});
