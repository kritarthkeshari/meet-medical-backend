import { Prisma } from '@prisma/client';
import prisma from '../../utils/prisma';
import config from '../../config';
import logger from '../../utils/logger';
import { razorpay } from '../../utils/razorpay';
import { classifyPayment, OpenRefund, PaymentLink, PaymentPurpose } from './razorpay-classify';

const SYNC_STATE_KEY = 'RAZORPAY_SYNC_STATE';
const PAGE_SIZE = 100;
const MAX_PAGES = 100;
/** Re-read the tail of the last window, so a payment created mid-sync is not missed. */
const CURSOR_OVERLAP_SECONDS = 3600;
const RECLASSIFY_BATCH = 500;
const REFRESH_OPEN_BATCH = 50;
const DEFAULT_STUCK_BOOKING_HOURS = 6;

/** Webhooks can arrive out of order. An older snapshot must not undo a newer state. */
const STATUS_RANK: Record<string, number> = { created: 0, failed: 1, authorized: 2, captured: 3, refunded: 4 };

const OPEN_LEDGER_REFUNDS = ['QUEUED', 'RETRY', 'SUBMITTED', 'REVIEW'];
const OPEN_INTENTS = ['QUEUED', 'RETRY', 'SUBMITTED', 'REVIEW'];

export const gatewayMode = () => config.RAZORPAY_MODE;

export interface ResolvedLink extends PaymentLink {
  service: string;
  bookingId?: string;
  bookingType?: string;
  bookingNumber?: number | null;
  bookingStatus?: string;
  linkSettled: boolean;
  userId?: string;
  patientName?: string;
  patientPhone?: string;
  linkMatchedBy?: string;
}

const none: ResolvedLink = { purpose: 'UNKNOWN', service: 'UNKNOWN', linkSettled: false };

const paise = (value: unknown) => Math.round(Number(value ?? 0) * 100);

function serviceOf(bookingType: string, booking: any): string {
  if (bookingType === 'DOCTOR') return 'DOCTOR_VISIT';
  if (bookingType === 'NURSING') return 'NURSE_VISIT';
  if (bookingType === 'AMBULANCE') return 'AMBULANCE';
  return booking.serviceType ?? 'UNKNOWN';
}

async function patientOf(patientId?: string | null) {
  if (!patientId) return {};
  const profile = await prisma.patientProfile.findUnique({ where: { id: patientId },
    select: { user: { select: { id: true, name: true, phone: true } } } });
  return profile?.user ? { userId: profile.user.id, patientName: profile.user.name ?? undefined, patientPhone: profile.user.phone ?? undefined } : {};
}

async function dueOnlinePaise(bookingType: string, booking: any): Promise<number | null> {
  if (bookingType === 'SERVICE') {
    const split = await prisma.bookingPaymentSplit.findFirst({ where: { bookingId: booking.id, method: 'ONLINE' } });
    if (split) return paise(split.amount);
    return paise(booking.amount) - paise(booking.walletAmount);
  }
  if (bookingType === 'DOCTOR') return paise(booking.amount);
  if (bookingType === 'NURSING') return paise(booking.estimatedPrice);
  return null;
}

async function linkToBooking(bookingType: string, booking: any, paymentId: string, matchedBy: string, orderMatches: boolean): Promise<ResolvedLink> {
  return {
    purpose: 'BOOKING',
    service: serviceOf(bookingType, booking),
    orderMatches,
    bookingId: booking.id,
    bookingType,
    bookingNumber: booking.bookingNumber ?? null,
    bookingStatus: booking.status,
    linkSettled: booking.razorpayPaymentId === paymentId,
    linkMatchedBy: matchedBy,
    booking: {
      status: booking.status,
      razorpayPaymentId: booking.razorpayPaymentId ?? null,
      scheduledAt: booking.scheduledAt ?? booking.preferredDate ?? null,
      dueOnlinePaise: await dueOnlinePaise(bookingType, booking),
    },
    ...(await patientOf(booking.patientId)),
  };
}

/** Same lookup in the same order for each table that holds a Razorpay reference. */
async function findBooking(where: Record<string, string>) {
  const service = await prisma.serviceBooking.findFirst({ where });
  if (service) return { type: 'SERVICE', booking: service as any };
  const doctor = await prisma.doctorBooking.findFirst({ where });
  if (doctor) return { type: 'DOCTOR', booking: doctor as any };
  const nursing = await prisma.nursingRequest.findFirst({ where });
  if (nursing) return { type: 'NURSING', booking: nursing as any };
  const ambulance = await prisma.ambulanceBooking.findFirst({ where });
  if (ambulance) return { type: 'AMBULANCE', booking: ambulance as any };
  return null;
}

/** Likely patient for a payment nothing else claims. Marked CONTACT: never proof. */
async function matchByContact(contact?: string | null) {
  const digits = (contact ?? '').replace(/\D/g, '').slice(-10);
  if (digits.length !== 10) return {};
  const user = await prisma.user.findFirst({ where: { phone: { endsWith: digits } },
    select: { id: true, name: true, phone: true } });
  return user ? { userId: user.id, patientName: user.name ?? undefined, patientPhone: user.phone ?? undefined, linkMatchedBy: 'CONTACT' } : {};
}

/** Works out what a payment paid for. Local records win; gateway reads only fill gaps. */
export async function resolveLink(payment: { id: string; orderId: string | null; notes: any; contact?: string | null }): Promise<ResolvedLink> {
  const notes = (payment.notes && typeof payment.notes === 'object') ? payment.notes as Record<string, any> : {};

  if (payment.orderId) {
    const topup = await prisma.patientWalletTransaction.findUnique({ where: { gatewayOrderId: payment.orderId },
      include: { wallet: { select: { user: { select: { id: true, name: true, phone: true } } } } } });
    if (topup) {
      const user = topup.wallet?.user;
      return { purpose: 'WALLET_TOPUP', service: 'WALLET_TOPUP', topupStatus: topup.status,
        linkSettled: topup.status === 'COMPLETED', linkMatchedBy: 'ORDER',
        userId: user?.id, patientName: user?.name ?? undefined, patientPhone: user?.phone ?? undefined };
    }
    const byOrder = await findBooking({ razorpayOrderId: payment.orderId });
    if (byOrder) return linkToBooking(byOrder.type, byOrder.booking, payment.id, 'ORDER', true);
  }

  const byPayment = await findBooking({ razorpayPaymentId: payment.id });
  if (byPayment) return linkToBooking(byPayment.type, byPayment.booking, payment.id, 'PAYMENT', true);

  const collection = await prisma.providerCollection.findFirst({ where: { OR: [
    { paymentId: payment.id },
    ...(notes.collectionId ? [{ id: String(notes.collectionId) }] : []),
  ] } });
  if (collection) {
    return { purpose: 'PROVIDER_COLLECTION', service: 'PROVIDER_COLLECTION', collectionStatus: collection.status,
      linkSettled: collection.status === 'PAID' && collection.paymentId === payment.id,
      bookingId: collection.bookingId, bookingType: collection.domain, linkMatchedBy: 'NOTES' };
  }

  if (notes.purpose === 'WALLET_TOPUP') {
    return { purpose: 'WALLET_TOPUP', service: 'WALLET_TOPUP', topupStatus: 'MISSING', linkSettled: false, linkMatchedBy: 'NOTES' };
  }

  // A second order created by a racing checkout, or a booking whose order id was
  // lost. Notes prove intent but the booking cannot settle from this order.
  if (notes.bookingId) {
    const byNotes = await findBooking({ id: String(notes.bookingId) });
    if (byNotes) return linkToBooking(byNotes.type, byNotes.booking, payment.id, 'NOTES', false);
  }

  return { ...none, ...(await matchByContact(payment.contact)) };
}

/** Razorpay's list omits links only QR codes and orders know about. Read them once, for orphans. */
async function enrichNotesFromGateway(payment: { id: string; orderId: string | null; notes: any }) {
  if (!razorpay) return payment.notes;
  const notes = (payment.notes && typeof payment.notes === 'object') ? { ...(payment.notes as object) } as any : {};
  try {
    if (!notes.bookingId && payment.orderId) {
      const order = await razorpay.orders.fetch(payment.orderId);
      Object.assign(notes, order?.notes ?? {});
      if (!notes.bookingId && order?.receipt) notes.receiptBookingId = order.receipt;
    } else if (!payment.orderId && !notes.collectionId) {
      const codes = await razorpay.qrCode?.all?.({ payment_id: payment.id });
      const code = codes?.items?.[0];
      if (code?.notes) Object.assign(notes, code.notes);
    }
  } catch (error) {
    logger.warn(`Could not enrich Razorpay payment ${payment.id}: ${(error as Error).message}`);
  }
  if (notes.receiptBookingId && !notes.bookingId) notes.bookingId = notes.receiptBookingId;
  return notes;
}

async function openRefundsFor(paymentId: string): Promise<OpenRefund[]> {
  const [ledger, intents] = await Promise.all([
    prisma.razorpayRefund.findMany({ where: { paymentId, status: { in: OPEN_LEDGER_REFUNDS } } }),
    prisma.bookingRefund.findMany({ where: { paymentId, method: 'ONLINE', status: { in: OPEN_INTENTS } } }),
  ]);
  const mirrored = new Set(ledger.map((row) => row.bookingRefundId).filter(Boolean));
  return [
    ...ledger.map((row) => ({ kind: 'LEDGER' as const, status: row.status, createdAt: row.createdAt, amountPaise: row.amountPaise })),
    ...intents.filter((row) => !mirrored.has(row.id))
      .map((row) => ({ kind: 'CANCELLATION' as const, status: row.status, createdAt: row.createdAt, amountPaise: row.amountPaise })),
  ];
}

async function stuckBookingHours(): Promise<number> {
  const row = await prisma.appConfig.findUnique({ where: { key: 'RAZORPAY_AUTOMATION' } }).catch(() => null);
  try {
    const hours = Number(JSON.parse(row?.value ?? '{}').stuckBookingHours);
    return Number.isFinite(hours) && hours > 0 ? hours : DEFAULT_STUCK_BOOKING_HOURS;
  } catch {
    return DEFAULT_STUCK_BOOKING_HOURS;
  }
}

/** Recomputes link and flag from current local state. Never calls out unless `enrich`. */
export async function classifyStored(paymentId: string, options: { enrich?: boolean } = {}) {
  const payment = await prisma.razorpayPayment.findUnique({ where: { id: paymentId } });
  if (!payment) return null;

  let link = await resolveLink(payment);
  let notes = payment.notes;
  if (options.enrich && link.purpose === 'UNKNOWN') {
    notes = await enrichNotesFromGateway(payment);
    link = await resolveLink({ ...payment, notes });
  }

  const result = classifyPayment({
    now: new Date(),
    id: payment.id,
    status: payment.status,
    amountPaise: payment.amountPaise,
    amountRefundedPaise: payment.amountRefundedPaise,
    gatewayCreatedAt: payment.gatewayCreatedAt,
    link,
    openRefunds: await openRefundsFor(payment.id),
    stuckBookingHours: await stuckBookingHours(),
  });

  // A new problem gets a new look, even if an earlier one was reviewed.
  const reviewedThis = Boolean(result.flag && payment.reviewedFlag === result.flag);

  return prisma.razorpayPayment.update({ where: { id: payment.id }, data: {
    notes: notes ?? Prisma.JsonNull,
    purpose: link.purpose as PaymentPurpose,
    service: link.service,
    bookingId: link.bookingId ?? null,
    bookingType: link.bookingType ?? null,
    bookingNumber: link.bookingNumber ?? null,
    bookingStatus: link.bookingStatus ?? null,
    linkSettled: link.linkSettled,
    userId: link.userId ?? null,
    patientName: link.patientName ?? null,
    patientPhone: link.patientPhone ?? null,
    linkMatchedBy: link.linkMatchedBy ?? null,
    flag: result.flag,
    flagDetail: result.detail,
    flaggedSince: result.flag ? (payment.flag === result.flag ? payment.flaggedSince : new Date()) : null,
    needsAttention: Boolean(result.flag) && !reviewedThis,
  } });
}

/** Stores a Razorpay payment entity. `authoritative` means it was read just now. */
export async function upsertPayment(entity: any, source: 'WEBHOOK' | 'SYNC', options: { authoritative?: boolean; classify?: boolean; enrich?: boolean } = {}) {
  if (!entity?.id || !String(entity.id).startsWith('pay_')) return null;
  const incoming = {
    orderId: entity.order_id ?? null,
    amountPaise: Number(entity.amount ?? 0),
    amountRefundedPaise: Number(entity.amount_refunded ?? 0),
    currency: entity.currency ?? 'INR',
    status: String(entity.status ?? 'created'),
    refundStatus: entity.refund_status ?? null,
    method: entity.method ?? null,
    email: entity.email || null,
    contact: entity.contact || null,
    description: entity.description ?? null,
    errorCode: entity.error_code ?? null,
    errorDescription: entity.error_description ?? null,
    notes: (entity.notes && !Array.isArray(entity.notes)) ? entity.notes : Prisma.JsonNull,
    gatewayCreatedAt: new Date(Number(entity.created_at ?? Date.now() / 1000) * 1000),
    lastSyncedAt: new Date(),
  };

  const existing = await prisma.razorpayPayment.findUnique({ where: { id: entity.id } });
  if (!existing) {
    await prisma.razorpayPayment.upsert({ where: { id: entity.id }, update: {},
      create: { id: entity.id, gatewayMode: gatewayMode(), source, ...incoming } });
  } else {
    const stale = !options.authoritative && (STATUS_RANK[incoming.status] ?? 0) < (STATUS_RANK[existing.status] ?? 0);
    await prisma.razorpayPayment.update({ where: { id: entity.id }, data: stale
      ? { lastSyncedAt: incoming.lastSyncedAt }
      : { ...incoming,
          // Keep notes already enriched from the order when a snapshot has none.
          notes: incoming.notes === Prisma.JsonNull ? (existing.notes ?? Prisma.JsonNull) : incoming.notes,
          amountRefundedPaise: options.authoritative ? incoming.amountRefundedPaise : Math.max(existing.amountRefundedPaise, incoming.amountRefundedPaise),
        } });
  }
  return options.classify === false ? entity.id : classifyStored(entity.id, { enrich: options.enrich });
}

/** Reads a payment from Razorpay and stores what it says now. */
export async function refreshFromGateway(paymentId: string) {
  const entity = await razorpay.payments.fetch(paymentId);
  await upsertPayment(entity, 'SYNC', { authoritative: true, classify: false });
  return classifyStored(paymentId, { enrich: true });
}

export interface SyncState {
  paymentsCursor?: number;
  refundsCursor?: number;
  lastRunAt?: string;
  lastSuccessAt?: string;
  lastError?: string | null;
  lastCounts?: { payments: number; refunds: number };
}

export async function readSyncState(): Promise<SyncState> {
  const row = await prisma.appConfig.findUnique({ where: { key: SYNC_STATE_KEY } });
  try { return row ? JSON.parse(row.value) : {}; } catch { return {}; }
}

async function writeSyncState(state: SyncState) {
  const value = JSON.stringify(state);
  await prisma.appConfig.upsert({ where: { key: SYNC_STATE_KEY }, update: { value }, create: { key: SYNC_STATE_KEY, value } });
}

/** Walks one of Razorpay's list endpoints. Returns false if it stopped at the page limit. */
async function walk(fetchPage: (skip: number) => Promise<any>, onItem: (item: any) => Promise<void>) {
  let seen = 0;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const response = await fetchPage(page * PAGE_SIZE);
    const items: any[] = response?.items ?? [];
    for (const item of items) { await onItem(item); seen += 1; }
    if (items.length < PAGE_SIZE) return { seen, complete: true };
  }
  return { seen, complete: false };
}

/**
 * Pulls Razorpay's own records into the ledger. This is what finds a captured
 * payment no webhook or callback ever told us about.
 */
export async function syncPaymentsFromGateway(
  range: { from?: number; to?: number },
  onRefund: (refund: any) => Promise<void>,
) {
  if (!razorpay) throw new Error('Razorpay is not configured.');
  const params = { ...(range.from ? { from: range.from } : {}), ...(range.to ? { to: range.to } : {}), count: PAGE_SIZE };
  const payments = await walk(
    (skip) => razorpay.payments.all({ ...params, skip }),
    async (item) => { await upsertPayment(item, 'SYNC', { authoritative: true, classify: true, enrich: true }); },
  );
  const refunds = await walk(
    (skip) => razorpay.refunds.all({ ...params, skip }),
    onRefund,
  );
  return { payments, refunds };
}

/** Incremental run from the saved cursor. Advances it only after a complete walk. */
export async function runIncrementalSync(onRefund: (refund: any) => Promise<void>) {
  const state = await readSyncState();
  const startedAt = Math.floor(Date.now() / 1000);
  const next: SyncState = { ...state, lastRunAt: new Date().toISOString() };
  try {
    const from = state.paymentsCursor ? state.paymentsCursor - CURSOR_OVERLAP_SECONDS : undefined;
    const result = await syncPaymentsFromGateway({ from }, onRefund);
    if (result.payments.complete) next.paymentsCursor = startedAt;
    if (result.refunds.complete) next.refundsCursor = startedAt;
    next.lastSuccessAt = new Date().toISOString();
    next.lastError = null;
    next.lastCounts = { payments: result.payments.seen, refunds: result.refunds.seen };
    await writeSyncState(next);
    return next;
  } catch (error: any) {
    next.lastError = String(error?.error?.description ?? error?.message ?? 'Sync failed').slice(0, 300);
    await writeSyncState(next);
    throw error;
  }
}

/**
 * Bookings move on without touching a payment, and "stuck" arrives with the passing
 * of time, so anything still in play is looked at again on every run.
 */
export async function reclassifyOpen() {
  const authorized = await prisma.razorpayPayment.findMany({
    where: { gatewayMode: gatewayMode(), status: { in: ['created', 'authorized'] } },
    orderBy: { lastSyncedAt: 'asc' }, take: REFRESH_OPEN_BATCH, select: { id: true },
  });
  if (razorpay) {
    for (const { id } of authorized) {
      await refreshFromGateway(id).catch((error) => logger.warn(`Could not refresh ${id}: ${(error as Error).message}`));
    }
  }
  const open = await prisma.razorpayPayment.findMany({
    where: { gatewayMode: gatewayMode(), OR: [
      { flag: { not: null } },
      { status: 'captured', bookingStatus: { notIn: ['COMPLETED', 'CANCELLED', 'REJECTED', 'EXPIRED'] } },
      { status: 'captured', bookingStatus: null },
    ] },
    orderBy: { updatedAt: 'asc' }, take: RECLASSIFY_BATCH, select: { id: true },
  });
  for (const { id } of open) await classifyStored(id);
  return open.length;
}

/** Writes one entry to the append-only action log. */
export function logPaymentAction(
  db: Pick<Prisma.TransactionClient, 'razorpayPaymentAction'>,
  entry: { paymentId?: string | null; refundId?: string | null; action: string; actor: PaymentActor; reason?: string | null; details?: Prisma.InputJsonValue },
) {
  return db.razorpayPaymentAction.create({ data: {
    paymentId: entry.paymentId ?? null,
    refundId: entry.refundId ?? null,
    action: entry.action,
    actorType: entry.actor.type,
    actorUserId: entry.actor.userId ?? null,
    actorName: entry.actor.name ?? null,
    reason: entry.reason?.slice(0, 500) ?? null,
    details: entry.details,
  } });
}

export interface PaymentActor {
  type: 'ADMIN' | 'AUTOMATION' | 'SYSTEM';
  userId?: string | null;
  name?: string | null;
}

export const SYSTEM_ACTOR: PaymentActor = { type: 'SYSTEM', name: 'System' };
