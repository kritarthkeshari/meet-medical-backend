import { bookingReferenceById } from '../../utils/booking-reference';
import { AdminNotificationPriority, BookingStatus, Prisma } from '@prisma/client';
import prisma from '../../utils/prisma';
import logger from '../../utils/logger';
import { notifyAdmins, pushLiveAdminAlert, raiseAdminNotification } from './admin-notifications.service';

/**
 * One function per business event, so each call site in the rest of the
 * codebase is a single fire-and-forget line and never has to know how a
 * notification is worded, routed or de-duplicated.
 *
 * Every function here looks up the names it needs itself and never throws:
 * the booking, payment or ticket that triggered it has already been committed,
 * and a notification problem must not be able to undo or delay it.
 */

const SERVICE_LABEL: Record<string, string> = {
  DOCTOR_VISIT: 'Doctor Visit',
  NURSE_VISIT: 'Nurse Visit',
  INJECTION: 'Injection at Home',
  PHYSIOTHERAPY: 'Physiotherapy',
  CARETAKER: 'Caretaker',
  AMBULANCE: 'Ambulance',
  MEDICAL_EQUIPMENT: 'Medical Equipment',
  MEDICINE_ORDER: 'Medicine Order',
  LAB_TEST: 'Lab Test',
};

const serviceLabel = (value?: string | null) =>
  value ? SERVICE_LABEL[value] ?? value.replace(/_/g, ' ').toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase()) : 'a service';

const shortRef = (id: string) => id.slice(0, 8).toUpperCase();

const rupees = (value: unknown) => {
  const n = Number(value);
  return Number.isFinite(n) ? `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 2 })}` : '';
};

/// Never lets a notification failure escape into the caller.
const safely = (fn: () => Promise<unknown>) => {
  void fn().catch(() => undefined);
};

/// The names a booking notification needs, from whichever table holds it.
async function bookingFacts(bookingId: string) {
  const service = await prisma.serviceBooking.findUnique({
    where: { id: bookingId },
    select: {
      id: true,
      serviceType: true,
      amount: true,
      staffId: true,
      patient: { select: { user: { select: { name: true } } } },
      staff: { select: { user: { select: { name: true } } } },
    },
  });
  if (service) {
    return {
      entityType: 'ServiceBooking',
      patientName: service.patient?.user?.name ?? 'A patient',
      providerName: service.staff?.user?.name ?? null,
      providerKey: service.staffId ?? 'none',
      service: serviceLabel(service.serviceType),
      amount: service.amount,
    };
  }

  const doctor = await prisma.doctorBooking.findUnique({
    where: { id: bookingId },
    select: { id: true, doctorId: true },
  });
  if (doctor) {
    return {
      entityType: 'DoctorBooking',
      patientName: 'A patient',
      providerName: null,
      providerKey: doctor.doctorId ?? 'none',
      service: 'Doctor Consultation',
      amount: null,
    };
  }

  return null;
}

// ─── Bookings ────────────────────────────────────────────────────────────────

export function onBookingCreated(bookingId: string) {
  safely(async () => {
    const facts = await bookingFacts(bookingId);
    if (!facts) return;
    await notifyAdmins({
      eventKey: 'booking.created',
      title: 'New Booking Received',
      message: `${facts.patientName} booked ${facts.service}.`,
      entityType: facts.entityType,
      entityId: bookingId,
      reference: await bookingReferenceById(bookingId),
      data: { service: facts.service, amount: facts.amount ? Number(facts.amount) : null },
      dedupeKey: `booking.created:${bookingId}`,
    });
  });
}

/**
 * Status changes, from any booking flow.
 *
 * De-duplicated per booking, and per provider where a provider is involved: a
 * status can be reported by more than one code path, and a provider standing at
 * an address can report "arrived" repeatedly, but the operation needs each fact
 * once. A booking accepted, dropped and accepted by someone else is two facts,
 * which is why the provider is part of the key.
 */
export function onBookingStatus(bookingId: string, status: BookingStatus | string) {
  safely(async () => {
    const facts = await bookingFacts(bookingId);
    if (!facts) return;

    const who = facts.providerName ?? 'The provider';
    const base = {
      entityType: facts.entityType,
      entityId: bookingId,
      reference: await bookingReferenceById(bookingId),
      data: { status, service: facts.service },
    };

    switch (status) {
      case BookingStatus.ACCEPTED:
        return notifyAdmins({
          ...base,
          eventKey: 'booking.accepted',
          title: 'Provider Assigned',
          message: `${who} accepted ${facts.patientName}’s ${facts.service} booking.`,
          dedupeKey: `booking.accepted:${bookingId}:${facts.providerKey}`,
        });
      case BookingStatus.ON_THE_WAY:
        return notifyAdmins({
          ...base,
          eventKey: 'provider.on_the_way',
          title: 'Provider On The Way',
          message: `${who} is on the way to ${facts.patientName}.`,
          dedupeKey: `provider.on_the_way:${bookingId}:${facts.providerKey}`,
        });
      case BookingStatus.ARRIVED:
        return notifyAdmins({
          ...base,
          eventKey: 'provider.arrived',
          title: 'Provider Arrived',
          message: `${who} has arrived at ${facts.patientName}’s location.`,
          dedupeKey: `provider.arrived:${bookingId}:${facts.providerKey}`,
        });
      case BookingStatus.IN_PROGRESS:
        return notifyAdmins({
          ...base,
          eventKey: 'patient.checked_in',
          title: 'Service Started',
          message: `${who} started ${facts.service} for ${facts.patientName}.`,
          dedupeKey: `patient.checked_in:${bookingId}`,
        });
      case BookingStatus.COMPLETED:
        return notifyAdmins({
          ...base,
          eventKey: 'patient.checked_out',
          title: 'Service Completed',
          message: `${facts.service} for ${facts.patientName} is complete.`,
          dedupeKey: `patient.checked_out:${bookingId}`,
        });
      case BookingStatus.CANCELLED:
        return notifyAdmins({
          ...base,
          eventKey: 'booking.cancelled',
          title: 'Booking Cancelled',
          message: `${facts.patientName}’s ${facts.service} booking was cancelled.`,
          dedupeKey: `booking.cancelled:${bookingId}`,
        });
      default:
        return null;
    }
  });
}

export function onBookingReleased(bookingId: string) {
  safely(async () => {
    const facts = await bookingFacts(bookingId);
    await notifyAdmins({
      eventKey: 'booking.released',
      title: 'Provider Dropped Booking',
      message: facts
        ? `The provider dropped ${facts.patientName}’s ${facts.service} booking. It is back in the pool and needs reassigning.`
        : 'A provider dropped a booking. It is back in the pool and needs reassigning.',
      entityType: facts?.entityType ?? 'ServiceBooking',
      entityId: bookingId,
      reference: await bookingReferenceById(bookingId),
      // Not de-duplicated: a booking dropped twice is two problems.
    });
  });
}

/**
 * A provider on the way to a patient has stopped reporting their position.
 * Once per trip per hour: a phone that stays dark is one problem, not sixty.
 */
export function onProviderLocationLost(input: { bookingId: string; providerUserId: string; providerName: string; lastFixAt: Date }) {
  safely(async () => {
    const facts = await bookingFacts(input.bookingId);
    const minutes = Math.max(1, Math.round((Date.now() - input.lastFixAt.getTime()) / 60000));
    const days = Math.floor(minutes / 1440);
    const hours = Math.floor((minutes % 1440) / 60);
    const mins = minutes % 60;
    const durationParts: string[] = [];
    if (days > 0) durationParts.push(`${days} day(s)`);
    if (hours > 0) durationParts.push(`${hours} hr(s)`);
    if (mins > 0 || durationParts.length === 0) durationParts.push(`${mins} min(s)`);
    const duration = durationParts.join(' ');

    await notifyAdmins({
      eventKey: 'provider.location_lost',
      title: 'Provider Location Lost',
      message: facts
        ? `${input.providerName} is on the way to ${facts.patientName} (${facts.service}) but has not shared their location for ${duration}. The patient's tracking map has stopped moving.`
        : `${input.providerName} is on the way to a patient but has not shared their location for ${duration}.`,
      entityType: facts?.entityType ?? 'ServiceBooking',
      entityId: input.bookingId,
      reference: await bookingReferenceById(input.bookingId),
      data: { providerUserId: input.providerUserId, lastFixAt: input.lastFixAt.toISOString() },
      dedupeKey: `provider.location_lost:${input.bookingId}:${Math.floor(Date.now() / 3_600_000)}`,
    });
  });
}

// ─── Payments & wallet ──────────────────────────────────────────────────────

export function onPaymentReceived(booking: { id: string; amount?: unknown; bookingType?: string }) {
  safely(async () => {
    const facts = await bookingFacts(booking.id);
    const amount = rupees(booking.amount ?? facts?.amount);
    await notifyAdmins({
      eventKey: 'payment.received',
      title: 'Payment Received',
      message: `${amount ? `${amount} received` : 'Payment received'} for ${facts?.patientName ?? 'a patient'}’s ${facts?.service ?? 'booking'}.`,
      entityType: facts?.entityType ?? 'ServiceBooking',
      entityId: booking.id,
      reference: await bookingReferenceById(booking.id),
      data: { amount: Number(booking.amount ?? facts?.amount ?? 0), bookingType: booking.bookingType ?? null },
      dedupeKey: `payment.received:${booking.id}`,
    });
  });
}

export function onPaymentFailed(input: { bookingId: string; amount?: unknown; reason?: string | null; attemptId?: string }) {
  safely(async () => {
    const facts = await bookingFacts(input.bookingId);
    const amount = rupees(input.amount ?? facts?.amount);
    const whose = `${facts?.patientName ?? 'a patient'}’s ${facts?.service ?? 'booking'}`;
    await notifyAdmins({
      eventKey: 'payment.failed',
      title: 'Payment Failed',
      message: `${amount ? `A ${amount} payment` : 'A payment'} for ${whose} failed${input.reason ? `: ${input.reason}` : '.'}`,
      entityType: facts?.entityType ?? 'ServiceBooking',
      entityId: input.bookingId,
      reference: await bookingReferenceById(input.bookingId),
      data: { reason: input.reason ?? null },
      // Each failed attempt is its own event, so the attempt is the key.
      dedupeKey: input.attemptId ? `payment.failed:${input.attemptId}` : undefined,
    });
  });
}

async function userName(userId: string) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { name: true } });
  return user?.name ?? 'A user';
}

export function onWalletTopup(input: { userId: string; amount: number; reference?: string | null }) {
  safely(async () => {
    const name = await userName(input.userId);
    await notifyAdmins({
      eventKey: 'wallet.topup',
      title: 'Wallet Top-up',
      message: `${name} added ${rupees(input.amount)} to their wallet.`,
      entityType: 'User',
      entityId: input.userId,
      reference: input.reference ?? undefined,
      data: { amount: input.amount },
      dedupeKey: input.reference ? `wallet.topup:${input.reference}` : undefined,
    });
  });
}

export function onRefundProcessed(input: { userId: string; bookingId: string; amount: number }) {
  safely(async () => {
    const name = await userName(input.userId);
    await notifyAdmins({
      eventKey: 'refund.processed',
      title: 'Refund Processed',
      message: `${rupees(input.amount)} was refunded to ${name}’s wallet.`,
      entityType: 'ServiceBooking',
      entityId: input.bookingId,
      reference: await bookingReferenceById(input.bookingId),
      data: { amount: input.amount },
      dedupeKey: `refund.processed:${input.bookingId}:${input.amount}`,
    });
  });
}

export function onWithdrawalRequested(input: { userId: string; amount: number; requestId?: string }) {
  safely(async () => {
    const name = await userName(input.userId);
    await notifyAdmins({
      eventKey: 'withdrawal.requested',
      title: 'Withdrawal Requested',
      message: `${name} asked to withdraw ${rupees(input.amount)} from their wallet.`,
      entityType: 'User',
      entityId: input.userId,
      data: { amount: input.amount },
      dedupeKey: input.requestId ? `withdrawal.requested:${input.requestId}` : undefined,
    });
  });
}

// ─── Complaints & service requests ──────────────────────────────────────────

export function onTicketCreated(ticket: { id: string; ticketNumber: string; subject: string; userId: string }) {
  safely(async () => {
    const name = await userName(ticket.userId);
    await notifyAdmins({
      eventKey: 'complaint.created',
      title: 'New Complaint',
      message: `${name} raised “${ticket.subject}”.`,
      entityType: 'SupportTicket',
      entityId: ticket.id,
      reference: ticket.ticketNumber,
      dedupeKey: `complaint.created:${ticket.id}`,
    });
  });
}

export function onNursingRequestCreated(requestId: string) {
  safely(async () => {
    const request = await prisma.nursingRequest.findUnique({
      where: { id: requestId },
      select: {
        id: true,
        nursingService: { select: { name: true } },
        patient: { select: { user: { select: { name: true } } } },
      },
    });
    if (!request) return;
    await notifyAdmins({
      eventKey: 'nursing.request_created',
      title: 'New Nursing Request',
      message: `${request.patient?.user?.name ?? 'A patient'} requested ${request.nursingService?.name ?? 'nursing care'}.`,
      entityType: 'NursingRequest',
      entityId: request.id,
      reference: await bookingReferenceById(request.id),
      dedupeKey: `nursing.request_created:${request.id}`,
    });
  });
}

// ─── System ─────────────────────────────────────────────────────────────────

/**
 * A server error.
 *
 * Collapsed to one notification per route and message per ten minutes. A
 * failing dependency throws on every request, and an inbox that fills with a
 * thousand copies of one outage hides the second, different outage behind it.
 */
const WINDOW_MS = 10 * 60 * 1000;

/// Prisma's "could not reach the database" family, by code and, for the
/// connection-pool and socket failures that arrive without one, by wording.
const DB_UNREACHABLE_CODES = new Set(['P1001', 'P1002', 'P1008', 'P1017', 'P2024']);

export function isDatabaseUnreachable(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientInitializationError) return true;
  if (error instanceof Prisma.PrismaClientKnownRequestError && DB_UNREACHABLE_CODES.has(error.code)) return true;
  const message = (error as Error | undefined)?.message ?? '';
  return /Can't reach database server|Timed out fetching a new connection|Server has closed the connection|Connection terminated unexpectedly/i.test(
    message,
  );
}

/**
 * One readable line from an error message.
 *
 * Prisma errors open with "Invalid `prisma.x()` invocation in <file path>" and a
 * block of numbered source lines, and end with the actual reason. The back
 * office needs the reason; the source excerpt and the server's file layout are
 * noise, so they are dropped here.
 */
export function summariseError(message: string): string {
  const lines = (message || '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => !/^Invalid `prisma\./.test(line))
    .filter((line) => !/^(?:→\s*)?\d+\s/.test(line))
    .filter((line) => !/^(?:[A-Za-z]:\\|\/)\S*\.(?:ts|js):\d+/.test(line))
    // Prisma's closing advice ("Please make sure your database server is running…").
    .filter((line) => !/^Please make sure\b/i.test(line));
  return (lines[lines.length - 1] ?? 'Unknown error').replace(/\s+/g, ' ').slice(0, 300);
}

const istTime = (ms: number) =>
  `${new Date(ms).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' })} IST`;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

export function onSystemError(input: { method: string; path: string; message: string; status: number; error?: unknown }) {
  const route = input.path.replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, ':id').split('?')[0];

  if (isDatabaseUnreachable(input.error ?? { message: input.message })) {
    onDatabaseUnreachable(`${input.method} ${route}`);
    return;
  }

  safely(async () => {
    const window = Math.floor(Date.now() / WINDOW_MS);
    const summary = summariseError(input.message);
    await notifyAdmins({
      eventKey: 'system.error',
      title: 'System Error',
      message: `${input.method} ${route} failed with ${input.status}: ${summary}`,
      data: { method: input.method, route, status: input.status },
      dedupeKey: `system.error:${input.method}:${route}:${summary.slice(0, 80)}:${window}`,
    });
  });
}

// ── Database outage ─────────────────────────────────────────────────────────
//
// While the database is down every request fails, and each would otherwise be
// its own "System Error" — one per endpoint, each carrying Prisma's source
// excerpt. Worse, none of them could actually be stored, because the inbox is
// in the database that is down.
//
// So an outage is reported once. If the alert can be stored straight away (a
// blip that is already over), it is an ordinary inbox notification. If not,
// admins get a live alert immediately, and the outage is written to the inbox
// once the database answers again — with how long it lasted and how many
// requests failed.

const outage = {
  since: 0,
  failures: 0,
  firstRoute: '',
  livePushed: false,
  reporting: false,
  attempts: 0,
  timer: null as NodeJS.Timeout | null,
};

const RETRY_MS = 30 * 1000;
/// Four hours of retries; past that the server log is the record.
const MAX_ATTEMPTS = 480;

function onDatabaseUnreachable(route: string) {
  if (!outage.since) {
    outage.since = Date.now();
    outage.firstRoute = route;
  }
  outage.failures += 1;

  // Already being reported: this failure only adds to the count.
  if (outage.reporting) return;
  outage.reporting = true;
  void reportOutage();
}

function resetOutage() {
  if (outage.timer) clearTimeout(outage.timer);
  Object.assign(outage, { since: 0, failures: 0, firstRoute: '', livePushed: false, reporting: false, attempts: 0, timer: null });
}

async function reportOutage() {
  outage.attempts += 1;
  outage.timer = null;

  const since = outage.since;
  const failed = plural(outage.failures, 'request');
  const window = Math.floor(since / WINDOW_MS);

  try {
    if (!outage.livePushed) {
      // Reachable again already: a short blip, reported as it happened.
      await raiseAdminNotification({
        eventKey: 'system.error',
        title: 'Database unreachable',
        message: `The API could not reach the database at ${istTime(since)}. ${failed} failed, starting with ${outage.firstRoute}. It answered again straight after.`,
        data: { kind: 'database_unreachable', since: new Date(since).toISOString(), failures: outage.failures, firstRoute: outage.firstRoute },
        dedupeKey: `system.database_unreachable:${window}`,
      });
    } else {
      const now = Date.now();
      const minutes = Math.max(1, Math.round((now - since) / 60000));
      await raiseAdminNotification({
        eventKey: 'system.error',
        title: 'Database connection restored',
        message: `The API could not reach the database from ${istTime(since)} to ${istTime(now)} (about ${plural(minutes, 'minute')}). ${failed} failed, starting with ${outage.firstRoute}.`,
        priority: AdminNotificationPriority.HIGH,
        data: {
          kind: 'database_restored',
          since: new Date(since).toISOString(),
          restoredAt: new Date(now).toISOString(),
          failures: outage.failures,
          firstRoute: outage.firstRoute,
        },
        dedupeKey: `system.database_restored:${window}`,
      });
    }
    resetOutage();
  } catch (error) {
    if (!outage.livePushed) {
      outage.livePushed = pushLiveAdminAlert({
        id: `database-unreachable:${since}`,
        eventKey: 'system.error',
        title: 'Database unreachable',
        message: `The API cannot reach the database since ${istTime(since)}. Requests are failing, starting with ${outage.firstRoute}. You will be told here when it is back.`,
        priority: AdminNotificationPriority.CRITICAL,
        data: { kind: 'database_unreachable', since: new Date(since).toISOString() },
      });
      logger.error(`[admin-notify] Database unreachable since ${new Date(since).toISOString()}: ${summariseError((error as Error).message)}`);
    }

    if (outage.attempts >= MAX_ATTEMPTS) {
      logger.error(`[admin-notify] Gave up recording the database outage that began ${new Date(since).toISOString()}.`);
      resetOutage();
      return;
    }
    outage.timer = setTimeout(() => void reportOutage(), RETRY_MS);
    outage.timer.unref?.();
  }
}

// ── Leads ───────────────────────────────────────────────────────────────────

async function leadFacts(leadId: string) {
  return prisma.crmLead.findUnique({
    where: { id: leadId },
    select: {
      id: true,
      name: true,
      trigger: true,
      temperature: true,
      serviceType: true,
      serviceLabel: true,
      estimatedValue: true,
      lastStep: true,
      failureKind: true,
      convertedValue: true,
      assignedTo: { select: { name: true } },
    },
  });
}

const LEAD_REASON: Record<string, string> = {
  CHECKOUT_ABANDONED: 'left the booking',
  PAYMENT_ABANDONED: 'left at payment without paying',
  BOOKING_FAILED: 'had a booking refused',
  BOOKING_CANCELLED: 'cancelled a booking',
  SIGNUP_NO_BOOKING: 'signed up and has not booked',
  MANUAL: 'was added',
};

export function onLeadCaptured(leadId: string) {
  safely(async () => {
    const lead = await leadFacts(leadId);
    if (!lead) return;
    const what = lead.serviceLabel ?? (lead.serviceType ? serviceLabel(lead.serviceType) : null);
    const value = lead.estimatedValue != null ? ` · ${rupees(lead.estimatedValue)}` : '';
    const reason =
      lead.trigger === 'BOOKING_FAILED' && lead.failureKind === 'OUT_OF_AREA'
        ? 'tried to book outside the service area'
        : LEAD_REASON[lead.trigger] ?? 'was captured';
    await notifyAdmins({
      eventKey: 'lead.captured',
      title: lead.temperature === 'HOT' ? 'Hot Lead Captured' : 'New Lead Captured',
      message: `${lead.name} ${reason}${what ? ` (${what}${lead.lastStep ? `, at ${lead.lastStep}` : ''})` : ''}${value}.${lead.assignedTo ? ` Assigned to ${lead.assignedTo.name}.` : ''}`,
      entityType: 'CrmLead',
      entityId: lead.id,
      reference: shortRef(lead.id),
      priority: lead.temperature === 'HOT' ? 'HIGH' : undefined,
      // Keyed on time as well, so a reopened lead is announced again.
      dedupeKey: `lead.captured:${lead.id}:${Math.floor(Date.now() / 60_000)}`,
    });
  });
}

export function onLeadSlaBreached(leadId: string) {
  safely(async () => {
    const lead = await leadFacts(leadId);
    if (!lead) return;
    await notifyAdmins({
      eventKey: 'lead.sla_breached',
      title: 'Lead Waiting for a Call',
      message: `Nobody has contacted ${lead.name}${lead.serviceLabel ? ` about ${lead.serviceLabel}` : ''} yet${lead.assignedTo ? ` (assigned to ${lead.assignedTo.name})` : ' and the lead is unassigned'}.`,
      entityType: 'CrmLead',
      entityId: lead.id,
      reference: shortRef(lead.id),
      dedupeKey: `lead.sla_breached:${lead.id}:${Math.floor(Date.now() / 3_600_000)}`,
    });
  });
}

export function onLeadConverted(leadId: string) {
  safely(async () => {
    const lead = await leadFacts(leadId);
    if (!lead) return;
    await notifyAdmins({
      eventKey: 'lead.converted',
      title: 'Lead Converted',
      message: `${lead.name} booked ${lead.serviceLabel ?? serviceLabel(lead.serviceType)}${lead.convertedValue != null ? ` for ${rupees(lead.convertedValue)}` : ''}.`,
      entityType: 'CrmLead',
      entityId: lead.id,
      reference: shortRef(lead.id),
      dedupeKey: `lead.converted:${lead.id}`,
    });
  });
}
