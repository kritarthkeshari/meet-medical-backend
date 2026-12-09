import { z } from 'zod';
import prisma from '../../utils/prisma';
import logger from '../../utils/logger';
import { razorpay } from '../../utils/razorpay';
import { PaymentFlag, refundRisk } from './razorpay-classify';
import { classifyStored, gatewayMode, logPaymentAction, PaymentActor, reclassifyOpen, refreshFromGateway, runIncrementalSync } from './razorpay-ledger.service';
import { RazorpayRefundService } from './razorpay-refund.service';

const SETTINGS_KEY = 'RAZORPAY_AUTOMATION';

export const REFUND_RULES: Record<string, PaymentFlag> = {
  REFUND_NO_BOOKING: 'CAPTURED_NO_BOOKING',
  REFUND_CANCELLED_BOOKING: 'BOOKING_CANCELLED_NO_REFUND',
  REFUND_DUPLICATE_PAYMENT: 'DUPLICATE_PAYMENT',
};
export const RETRY_SETTLEMENT_RULE = 'RETRY_SETTLEMENT';

const rule = (afterHours: number) => z.object({
  enabled: z.boolean().default(false),
  afterHours: z.number().min(1).max(24 * 30).default(afterHours),
}).default({ enabled: false, afterHours });

export const automationSettingsSchema = z.object({
  /** Master switch. Nothing below runs while this is off. */
  enabled: z.boolean().default(false),
  /** Records what would have been refunded, and moves nothing. */
  dryRun: z.boolean().default(true),
  maxAmountPaise: z.number().int().min(100).max(10_000_000).default(500_000),
  maxRefundsPerDay: z.number().int().min(1).max(1000).default(20),
  stuckBookingHours: z.number().min(1).max(24 * 14).default(6),
  rules: z.object({
    REFUND_NO_BOOKING: rule(24),
    REFUND_CANCELLED_BOOKING: rule(6),
    REFUND_DUPLICATE_PAYMENT: rule(6),
    RETRY_SETTLEMENT: rule(1),
  }).default({}),
});

export type AutomationSettings = z.infer<typeof automationSettingsSchema> & {
  /** Set by the server when the master switch goes on. Older payments are never touched. */
  enabledAt?: string | null;
  updatedAt?: string | null;
  updatedByName?: string | null;
};

const AUTOMATION_ACTOR: PaymentActor = { type: 'AUTOMATION', name: 'Automation' };

export async function readAutomationSettings(): Promise<AutomationSettings> {
  const row = await prisma.appConfig.findUnique({ where: { key: SETTINGS_KEY } });
  let stored: any = {};
  try { stored = row ? JSON.parse(row.value) : {}; } catch { stored = {}; }
  const parsed = automationSettingsSchema.safeParse(stored);
  const settings = parsed.success ? parsed.data : automationSettingsSchema.parse({});
  return { ...settings, enabledAt: stored.enabledAt ?? null, updatedAt: stored.updatedAt ?? null, updatedByName: stored.updatedByName ?? null };
}

export async function saveAutomationSettings(input: unknown, actor: PaymentActor, reason: string) {
  const next = automationSettingsSchema.parse(input);
  const previous = await readAutomationSettings();
  const enabledAt = next.enabled ? (previous.enabled && previous.enabledAt ? previous.enabledAt : new Date().toISOString()) : null;
  const stored: AutomationSettings = { ...next, enabledAt, updatedAt: new Date().toISOString(), updatedByName: actor.name ?? null };
  const value = JSON.stringify(stored);
  await prisma.appConfig.upsert({ where: { key: SETTINGS_KEY }, update: { value }, create: { key: SETTINGS_KEY, value } });
  await logPaymentAction(prisma, { action: 'AUTOMATION_SETTINGS_CHANGED', actor, reason,
    details: { before: previous as any, after: stored as any } });
  return stored;
}

export interface Candidate {
  paymentId: string;
  ruleKey: string;
  amountPaise: number;
  eligible: boolean;
  blockedBy: string | null;
}

/** Every refund rule's current matches, and why any of them would be held back. */
export async function findCandidates(settings: AutomationSettings, now = new Date()): Promise<Candidate[]> {
  const out: Candidate[] = [];
  const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  let used = await prisma.razorpayRefund.count({ where: { source: 'AUTOMATION', createdAt: { gte: startOfDay } } });

  for (const [ruleKey, flag] of Object.entries(REFUND_RULES)) {
    const config = (settings.rules as any)[ruleKey];
    if (!config?.enabled) continue;
    const rows = await prisma.razorpayPayment.findMany({
      // Reviewed payments are out: an operator has already decided about them.
      where: { gatewayMode: gatewayMode(), flag, needsAttention: true, status: 'captured',
        flaggedSince: { lte: new Date(now.getTime() - config.afterHours * 3_600_000) } },
      orderBy: { gatewayCreatedAt: 'asc' }, take: 100,
    });
    for (const row of rows) {
      const amountPaise = row.amountPaise - row.amountRefundedPaise;
      let blockedBy: string | null = null;
      if (!settings.enabledAt || row.gatewayCreatedAt < new Date(settings.enabledAt)) blockedBy = 'Captured before automation was switched on';
      else if (refundRisk(row)) blockedBy = 'Needs an admin to confirm';
      else if (amountPaise > settings.maxAmountPaise) blockedBy = 'Above the per-refund limit';
      else if (used >= settings.maxRefundsPerDay) blockedBy = 'Daily limit reached';
      if (!blockedBy && !settings.dryRun) used += 1;
      out.push({ paymentId: row.id, ruleKey, amountPaise, eligible: !blockedBy, blockedBy });
    }
  }
  return out;
}

async function loggedOnce(paymentId: string, action: string, ruleKey: string) {
  const previous = await prisma.razorpayPaymentAction.findFirst({ where: { paymentId, action, details: { path: ['ruleKey'], equals: ruleKey } }, select: { id: true } });
  return Boolean(previous);
}

async function runRefundRules(settings: AutomationSettings) {
  for (const candidate of await findCandidates(settings)) {
    const { paymentId, ruleKey, amountPaise } = candidate;
    const details = { ruleKey, amountPaise };

    if (!candidate.eligible) {
      if (!(await loggedOnce(paymentId, 'AUTO_REFUND_HELD', ruleKey))) {
        await logPaymentAction(prisma, { paymentId, action: 'AUTO_REFUND_HELD', actor: AUTOMATION_ACTOR, reason: candidate.blockedBy, details });
      }
      continue;
    }
    if (settings.dryRun) {
      if (!(await loggedOnce(paymentId, 'AUTO_REFUND_DRY_RUN', ruleKey))) {
        await logPaymentAction(prisma, { paymentId, action: 'AUTO_REFUND_DRY_RUN', actor: AUTOMATION_ACTOR, reason: 'Dry run: no money moved', details });
      }
      continue;
    }

    try {
      // The flag may be minutes old. Look again at Razorpay and local state first.
      const current = await refreshFromGateway(paymentId);
      if (current?.flag !== REFUND_RULES[ruleKey] || !current.needsAttention || current.status !== 'captured') continue;
      await RazorpayRefundService.create({
        paymentId,
        full: true,
        reason: `Automatic refund: ${ruleKey}`,
        // One rule refunds one payment once, however many times this runs.
        idempotencyKey: `auto_${ruleKey}_${paymentId}`,
        actor: AUTOMATION_ACTOR,
        source: 'AUTOMATION',
        ruleKey,
      });
    } catch (error: any) {
      logger.error(`Automatic refund of ${paymentId} failed: ${error?.message ?? error?.error?.description}`);
      if (!(await loggedOnce(paymentId, 'AUTO_REFUND_ERROR', ruleKey))) {
        await logPaymentAction(prisma, { paymentId, action: 'AUTO_REFUND_ERROR', actor: AUTOMATION_ACTOR, reason: String(error?.message ?? 'Failed').slice(0, 300), details });
      }
    }
  }
}

/** Settling moves no money out, but it does dispatch the booking, so it has its own switch. */
async function runSettlementRule(settings: AutomationSettings, settle: (paymentId: string) => Promise<unknown>) {
  const config = settings.rules.RETRY_SETTLEMENT;
  if (!config.enabled) return;
  const rows = await prisma.razorpayPayment.findMany({
    where: { gatewayMode: gatewayMode(), flag: { in: ['CAPTURED_NOT_SETTLED', 'TOPUP_NOT_CREDITED', 'COLLECTION_NOT_SETTLED'] }, needsAttention: true,
      flaggedSince: { lte: new Date(Date.now() - config.afterHours * 3_600_000) } },
    orderBy: { gatewayCreatedAt: 'asc' }, take: 25, select: { id: true },
  });
  for (const { id } of rows) {
    if (await loggedOnce(id, settings.dryRun ? 'AUTO_SETTLE_DRY_RUN' : 'AUTO_SETTLE_ATTEMPTED', RETRY_SETTLEMENT_RULE)) continue;
    const details = { ruleKey: RETRY_SETTLEMENT_RULE };
    if (settings.dryRun) {
      await logPaymentAction(prisma, { paymentId: id, action: 'AUTO_SETTLE_DRY_RUN', actor: AUTOMATION_ACTOR, reason: 'Dry run: nothing changed', details });
      continue;
    }
    await logPaymentAction(prisma, { paymentId: id, action: 'AUTO_SETTLE_ATTEMPTED', actor: AUTOMATION_ACTOR, details });
    await settle(id).catch((error) => logger.error(`Automatic settlement of ${id} failed: ${error?.message}`));
    await classifyStored(id).catch(() => null);
  }
}

export async function runAutomation(settle: (paymentId: string) => Promise<unknown>) {
  const settings = await readAutomationSettings();
  if (!settings.enabled) return { ran: false };
  await runRefundRules(settings);
  await runSettlementRule(settings, settle);
  return { ran: true };
}

let running = false;
let lastWorkerError: string | null = null;

/** One full cycle: pull from Razorpay, re-check open payments, then apply any rules. */
export async function runLedgerCycle() {
  if (razorpay) await runIncrementalSync((refund) => RazorpayRefundService.recordGatewayRefund(refund));
  await reclassifyOpen();
  // Loaded here because the settlement path imports the whole booking stack.
  const { RazorpayAdminService } = await import('./razorpay-admin.service');
  await runAutomation((paymentId) => RazorpayAdminService.settle(paymentId));
}

export async function flushRazorpayLedger() {
  if (running) return;
  running = true;
  try {
    await runLedgerCycle();
    lastWorkerError = null;
  } catch (error: any) {
    const message = String(error?.error?.description ?? error?.message ?? 'Ledger cycle failed');
    if (message !== lastWorkerError) logger.error(`Razorpay ledger worker (check migration 202611090001_razorpay_payment_ledger): ${message}`);
    lastWorkerError = message;
  } finally {
    running = false;
  }
}
