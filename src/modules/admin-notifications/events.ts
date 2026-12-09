import {
  AdminNotificationCategory as Category,
  AdminNotificationPriority as Priority,
  NotificationChannel as Channel,
} from '@prisma/client';

/**
 * Every event the back office can be told about.
 *
 * Defined in code rather than in the database, because each one is raised from
 * a specific place in the codebase and an event with no code behind it is a
 * setting that does nothing. The database only stores how an admin has chosen
 * to handle each one; rows are created from these defaults the first time they
 * are needed, so adding an event here needs no migration.
 *
 * `wired` records whether anything in the codebase actually raises the event.
 * Unwired events are listed so the rules screen is complete and honest about
 * what is not yet connected, rather than offering a toggle that can never fire.
 */

export interface EventDefinition {
  key: string;
  label: string;
  description: string;
  category: Category;
  priority: Priority;
  channels: Channel[];
  /// Roles that receive it by default. Only ADMIN and SUPPORT_AGENT exist.
  notifyRoles: string[];
  wired: boolean;
}

const ADMINS = ['ADMIN'];
const ADMINS_AND_SUPPORT = ['ADMIN', 'SUPPORT_AGENT'];

export const EVENTS: EventDefinition[] = [
  { key: 'account.deletion_requested', label: 'Account deletion requested', description: 'An account owner asks to delete their account and data.', category: Category.SYSTEM, priority: Priority.HIGH, channels: [Channel.IN_APP], notifyRoles: ADMINS, wired: true },
  // ── Booking & patient ───────────────────────────────────────────────────
  {
    key: 'booking.created',
    label: 'New Booking Created',
    description: 'A patient books a service from the app or the website.',
    category: Category.BOOKING,
    priority: Priority.HIGH,
    channels: [Channel.IN_APP, Channel.EMAIL, Channel.WHATSAPP],
    notifyRoles: ADMINS,
    wired: true,
  },
  {
    key: 'booking.accepted',
    label: 'Provider Assigned',
    description: 'A provider accepts a booking and is assigned to it.',
    category: Category.BOOKING,
    priority: Priority.NORMAL,
    channels: [Channel.IN_APP],
    notifyRoles: ADMINS,
    wired: true,
  },
  {
    key: 'booking.released',
    label: 'Provider Dropped Booking',
    description: 'An assigned provider drops a booking and it goes back to the pool.',
    category: Category.BOOKING,
    priority: Priority.HIGH,
    channels: [Channel.IN_APP, Channel.EMAIL],
    notifyRoles: ADMINS,
    wired: true,
  },
  {
    key: 'booking.cancelled',
    label: 'Booking Cancelled',
    description: 'A booking is cancelled by the patient, the provider or an admin.',
    category: Category.BOOKING,
    priority: Priority.HIGH,
    channels: [Channel.IN_APP, Channel.EMAIL, Channel.WHATSAPP],
    notifyRoles: ADMINS_AND_SUPPORT,
    wired: true,
  },
  {
    key: 'patient.checked_in',
    label: 'Service Started',
    description: 'The provider starts the service at the patient’s location.',
    category: Category.PATIENT,
    priority: Priority.NORMAL,
    channels: [Channel.IN_APP],
    notifyRoles: ADMINS,
    wired: true,
  },
  {
    key: 'patient.checked_out',
    label: 'Service Completed',
    description: 'The provider completes the service and the visit closes.',
    category: Category.PATIENT,
    priority: Priority.NORMAL,
    channels: [Channel.IN_APP],
    notifyRoles: ADMINS,
    wired: true,
  },

  // ── Provider ────────────────────────────────────────────────────────────
  { key: 'provider.registration_submitted', label: 'Provider Registration', description: 'A provider submits their registration for review.', category: Category.PROVIDER, priority: Priority.HIGH, channels: [Channel.IN_APP], notifyRoles: ADMINS, wired: true },
  { key: 'provider.profile_submitted', label: 'Provider Profile Review', description: 'A provider submits a completed profile for approval.', category: Category.PROVIDER, priority: Priority.HIGH, channels: [Channel.IN_APP], notifyRoles: ADMINS, wired: true },
  {
    key: 'provider.on_the_way',
    label: 'Provider On The Way',
    description: 'The assigned provider sets off towards the patient.',
    category: Category.PROVIDER,
    priority: Priority.LOW,
    channels: [Channel.IN_APP],
    notifyRoles: ADMINS,
    wired: true,
  },
  {
    key: 'attendance.day_verified',
    label: 'Daily Attendance Verified',
    description: 'A provider verifies one day’s attendance OTP with the patient.',
    category: Category.PROVIDER,
    priority: Priority.NORMAL,
    channels: [Channel.IN_APP],
    notifyRoles: ADMINS,
    wired: true,
  },
  {
    key: 'provider.arrived',
    label: 'Provider Arrived',
    description: 'The provider reaches the patient’s location.',
    category: Category.PROVIDER,
    priority: Priority.NORMAL,
    channels: [Channel.IN_APP],
    notifyRoles: ADMINS,
    wired: true,
  },
  {
    key: 'provider.location_lost',
    label: 'Provider Location Lost',
    description: 'A provider on the way to a patient stops sharing their location for 3 minutes.',
    category: Category.PROVIDER,
    priority: Priority.HIGH,
    channels: [Channel.IN_APP],
    notifyRoles: ADMINS,
    wired: true,
  },
  {
    key: 'provider.document_expiring',
    label: 'Provider Document Expiring',
    description: 'A provider’s ID or licence is close to its expiry date.',
    category: Category.PROVIDER,
    priority: Priority.MEDIUM,
    channels: [Channel.IN_APP, Channel.EMAIL],
    notifyRoles: ADMINS,
    // Provider documents carry no expiry date in the schema, so there is
    // nothing to check against yet.
    wired: false,
  },

  // ── Payment & wallet ────────────────────────────────────────────────────
  {
    key: 'payment.received',
    label: 'Payment Received',
    description: 'A booking payment is captured successfully.',
    category: Category.PAYMENT,
    priority: Priority.MEDIUM,
    channels: [Channel.IN_APP, Channel.EMAIL],
    notifyRoles: ADMINS,
    wired: true,
  },
  {
    key: 'payment.failed',
    label: 'Payment Failed',
    description: 'A payment attempt for a booking fails.',
    category: Category.PAYMENT,
    priority: Priority.HIGH,
    channels: [Channel.IN_APP, Channel.EMAIL],
    notifyRoles: ADMINS_AND_SUPPORT,
    wired: true,
  },
  {
    key: 'wallet.topup',
    label: 'Wallet Top-up',
    description: 'A patient adds money to their wallet.',
    category: Category.WALLET,
    priority: Priority.NORMAL,
    channels: [Channel.IN_APP],
    notifyRoles: ADMINS,
    wired: true,
  },
  {
    key: 'refund.processed',
    label: 'Refund Processed',
    description: 'A refund for a booking is credited to the patient’s wallet.',
    category: Category.WALLET,
    priority: Priority.MEDIUM,
    channels: [Channel.IN_APP, Channel.EMAIL],
    notifyRoles: ADMINS,
    wired: true,
  },
  {
    key: 'withdrawal.requested',
    label: 'Withdrawal Requested',
    description: 'A patient asks to withdraw money from their wallet.',
    category: Category.WALLET,
    priority: Priority.HIGH,
    channels: [Channel.IN_APP, Channel.EMAIL],
    notifyRoles: ADMINS,
    wired: true,
  },

  // ── Complaint ───────────────────────────────────────────────────────────
  {
    key: 'complaint.created',
    label: 'New Complaint',
    description: 'A patient or provider raises a complaint or support request.',
    category: Category.COMPLAINT,
    priority: Priority.HIGH,
    channels: [Channel.IN_APP, Channel.EMAIL],
    notifyRoles: ADMINS_AND_SUPPORT,
    wired: true,
  },

  // ── Service ─────────────────────────────────────────────────────────────
  {
    key: 'nursing.request_created',
    label: 'New Nursing Request',
    description: 'A patient requests long-term nursing or caretaker care.',
    category: Category.SERVICE,
    priority: Priority.HIGH,
    channels: [Channel.IN_APP, Channel.EMAIL],
    notifyRoles: ADMINS,
    wired: true,
  },

  {
    key: 'care.visit_requested',
    label: 'Care Plan Visit Requested',
    description: 'A care-plan subscriber requests a home visit, call or hospital appointment.',
    category: Category.SERVICE,
    priority: Priority.HIGH,
    channels: [Channel.IN_APP],
    notifyRoles: ADMINS,
    wired: true,
  },
  {
    key: 'care.visit_cancelled',
    label: 'Care Plan Visit Cancelled',
    description: 'A care-plan subscriber cancels a visit they had requested.',
    category: Category.SERVICE,
    priority: Priority.NORMAL,
    channels: [Channel.IN_APP],
    notifyRoles: ADMINS,
    wired: true,
  },

  // ── Leads ───────────────────────────────────────────────────────────────
  {
    key: 'lead.captured',
    label: 'New Lead Captured',
    description: 'A patient leaves a booking part-way, has a booking refused, cancels, or signs up without booking.',
    category: Category.LEAD,
    priority: Priority.MEDIUM,
    channels: [Channel.IN_APP],
    notifyRoles: ADMINS_AND_SUPPORT,
    wired: true,
  },
  {
    key: 'lead.sla_breached',
    label: 'Lead Not Contacted in Time',
    description: 'Nobody has reached out to a lead within its first-contact time.',
    category: Category.LEAD,
    priority: Priority.HIGH,
    channels: [Channel.IN_APP],
    notifyRoles: ADMINS_AND_SUPPORT,
    wired: true,
  },
  {
    key: 'lead.converted',
    label: 'Lead Converted',
    description: 'A lead goes on to book the service it was raised for.',
    category: Category.LEAD,
    priority: Priority.NORMAL,
    channels: [Channel.IN_APP],
    notifyRoles: ADMINS,
    wired: true,
  },

  // ── System ──────────────────────────────────────────────────────────────
  {
    key: 'system.error',
    label: 'System Error',
    description: 'The API fails a request with a server error.',
    category: Category.SYSTEM,
    priority: Priority.CRITICAL,
    channels: [Channel.IN_APP, Channel.EMAIL],
    notifyRoles: ADMINS,
    wired: true,
  },
  {
    key: 'system.test',
    label: 'Test Notification',
    description: 'Sent from the settings screen to check a configuration.',
    category: Category.SYSTEM,
    priority: Priority.NORMAL,
    channels: [Channel.IN_APP],
    notifyRoles: ADMINS,
    wired: true,
  },
];

export const EVENTS_BY_KEY = new Map(EVENTS.map((e) => [e.key, e]));

/// The roles a notification can be routed to. Only these exist in `Role`.
export const NOTIFY_ROLES = [
  { value: 'ADMIN', label: 'Admins' },
  { value: 'SUPPORT_AGENT', label: 'Support agents' },
];
