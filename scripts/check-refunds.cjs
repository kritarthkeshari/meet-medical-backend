// Read-only configuration/database/gateway check. Never creates a refund.
require('dotenv').config();
const axios = require('axios');
const { PrismaClient } = require('@prisma/client');
const db = new PrismaClient();
async function main() {
  const mode = process.env.RAZORPAY_MODE || 'test';
  const key = process.env.RAZORPAY_KEY_ID;
  const matches = !!key?.startsWith(`rzp_${mode}_`);
  console.log(JSON.stringify({ mode, keyMatchesMode: matches,
    gatewaySecretConfigured: !!process.env.RAZORPAY_KEY_SECRET,
    webhookSecretConfigured: !!process.env.RAZORPAY_WEBHOOK_SECRET,
    automaticOnlineRefundsEnabled: process.env.BOOKING_AUTO_REFUNDS_ENABLED === 'true' }));
  if (!matches || !process.env.RAZORPAY_KEY_SECRET) throw Error('Configure matching Razorpay mode and credentials.');
  const checks = await Promise.allSettled([
    db.$queryRaw`SELECT to_regclass('public.booking_refunds')::text AS refunds`,
    axios.get('https://api.razorpay.com/v1/payments', { params: { count: 1 }, timeout: 15000,
      auth: { username: key, password: process.env.RAZORPAY_KEY_SECRET } }),
  ]);
  console.log(JSON.stringify({ databaseReachable: checks[0].status === 'fulfilled',
    refundTablePresent: checks[0].status === 'fulfilled' ? !!checks[0].value[0].refunds : null,
    razorpayAuthenticatedRead: checks[1].status === 'fulfilled' ? 'passed' : 'failed',
    gatewayHttpStatus: checks[1].status === 'rejected' ? checks[1].reason?.response?.status ?? null : 200,
    paymentsOrRefundsCreated: false }));
  if (checks.some(c => c.status === 'rejected')) process.exitCode = 1;
}
main().catch(error => { console.error(`Refund preflight failed: ${error.response ? `gateway HTTP ${error.response.status}` : error.message}`); process.exitCode = 1; }).finally(() => db.$disconnect());
