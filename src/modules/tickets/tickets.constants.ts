import {
  TicketCategory,
  TicketPriority,
  TicketEscalationTrigger,
  TicketEscalationTarget,
  TicketEscalationAction,
  TicketNotificationEvent,
} from '@prisma/client';

/**
 * Defaults for the configurable half of the support desk.
 *
 * The desk is admin-configurable end to end, which means every settings screen
 * reads from a table that starts empty. Rather than ship an admin a blank
 * "Ticket Categories" page and a ticket flow with nothing to file under, the
 * config service seeds these rows the first time anything asks for them. Once
 * seeded they are ordinary rows: editing or deleting one sticks, and nothing
 * here is re-applied on top.
 */

export const DEFAULT_CATEGORIES: Array<{
  name: string;
  description: string;
  icon: string;
  color: string;
  defaultPriority: TicketPriority;
  legacyCategory: TicketCategory;
  subCategories: Array<{ name: string; slaHours: number }>;
}> = [
  {
    name: 'Booking & Appointment',
    description:
      'All issues related to booking, appointment, reschedule, cancellation and related problems.',
    icon: 'CalendarDays',
    color: '#7C3AED',
    defaultPriority: TicketPriority.HIGH,
    legacyCategory: TicketCategory.BOOKING,
    subCategories: [
      { name: 'Booking Issue', slaHours: 4 },
      { name: 'Reschedule / Cancellation', slaHours: 6 },
      { name: 'Staff Not Arrived', slaHours: 8 },
      { name: 'Late Arrival', slaHours: 8 },
      { name: 'Wrong Appointment Details', slaHours: 6 },
    ],
  },
  {
    name: 'Service Related',
    description: 'Quality, completeness and correctness of the service delivered at home.',
    icon: 'Package',
    color: '#2563EB',
    defaultPriority: TicketPriority.HIGH,
    legacyCategory: TicketCategory.SERVICE_QUALITY,
    subCategories: [
      { name: 'Service Quality Issue', slaHours: 8 },
      { name: 'Incomplete Service', slaHours: 8 },
      { name: 'Wrong Service Provided', slaHours: 6 },
      { name: 'Equipment Not Working', slaHours: 6 },
      { name: 'Service Not Started', slaHours: 4 },
    ],
  },
  {
    name: 'Staff / Caregiver',
    description: 'Conduct, behaviour, punctuality and replacement requests for assigned staff.',
    icon: 'Users',
    color: '#0D9488',
    defaultPriority: TicketPriority.MEDIUM,
    legacyCategory: TicketCategory.SERVICE_QUALITY,
    subCategories: [
      { name: 'Staff Behaviour', slaHours: 12 },
      { name: 'Staff Not Arrived', slaHours: 4 },
      { name: 'Replacement Request', slaHours: 8 },
      { name: 'Unprofessional Conduct', slaHours: 8 },
      { name: 'Staff Not Reachable', slaHours: 4 },
    ],
  },
  {
    name: 'Payment & Refund',
    description: 'Failed payments, incorrect amounts, refunds and wallet discrepancies.',
    icon: 'Wallet',
    color: '#F59E0B',
    defaultPriority: TicketPriority.HIGH,
    legacyCategory: TicketCategory.PAYMENT,
    subCategories: [
      { name: 'Payment Failed', slaHours: 4 },
      { name: 'Amount Deducted, Booking Not Created', slaHours: 2 },
      { name: 'Refund Not Received', slaHours: 24 },
      { name: 'Incorrect Amount Charged', slaHours: 8 },
      { name: 'Wallet / Coupon Issue', slaHours: 12 },
    ],
  },
  {
    name: 'Medicine & Pharmacy',
    description: 'Medicine orders — delivery, substitution, damage and prescription mismatches.',
    icon: 'Pill',
    color: '#8B5CF6',
    defaultPriority: TicketPriority.MEDIUM,
    legacyCategory: TicketCategory.OTHER,
    subCategories: [
      { name: 'Medicine Not Delivered', slaHours: 6 },
      { name: 'Wrong Medicine Delivered', slaHours: 4 },
      { name: 'Damaged / Expired Medicine', slaHours: 4 },
      { name: 'Missing Items in Order', slaHours: 6 },
      { name: 'Prescription Mismatch', slaHours: 6 },
    ],
  },
  {
    name: 'Lab & Diagnostic',
    description: 'Sample collection, report delivery and diagnostic accuracy.',
    icon: 'FlaskConical',
    color: '#EF4444',
    defaultPriority: TicketPriority.MEDIUM,
    legacyCategory: TicketCategory.OTHER,
    subCategories: [
      { name: 'Sample Collection Issue', slaHours: 6 },
      { name: 'Report Delayed', slaHours: 12 },
      { name: 'Report Not Received', slaHours: 12 },
      { name: 'Incorrect Report', slaHours: 8 },
      { name: 'Rescheduling Sample Pickup', slaHours: 8 },
    ],
  },
  {
    name: 'Account & App',
    description: 'Login, OTP, profile and general application problems.',
    icon: 'Smartphone',
    color: '#10B981',
    defaultPriority: TicketPriority.LOW,
    legacyCategory: TicketCategory.TECHNICAL,
    subCategories: [
      { name: 'Login / OTP Issue', slaHours: 4 },
      { name: 'Profile Update Issue', slaHours: 24 },
      { name: 'App Crash / Bug', slaHours: 24 },
      { name: 'Notification Not Received', slaHours: 24 },
      { name: 'Feature Request / Feedback', slaHours: 48 },
    ],
  },
  {
    name: 'Membership',
    description: 'Subscription plans — activation, benefits and cancellation.',
    icon: 'Star',
    color: '#F97316',
    defaultPriority: TicketPriority.LOW,
    legacyCategory: TicketCategory.ACCOUNT,
    subCategories: [
      { name: 'Plan Not Activated', slaHours: 8 },
      { name: 'Benefits Not Applied', slaHours: 12 },
      { name: 'Cancellation Request', slaHours: 24 },
    ],
  },
  {
    name: 'Location & Visit',
    description: 'Service area coverage, address and visit-location problems.',
    icon: 'MapPin',
    color: '#6366F1',
    defaultPriority: TicketPriority.MEDIUM,
    legacyCategory: TicketCategory.OTHER,
    subCategories: [
      { name: 'Area Not Serviceable', slaHours: 12 },
      { name: 'Wrong Address Captured', slaHours: 6 },
      { name: 'Staff Could Not Locate Address', slaHours: 4 },
      { name: 'Visit Tracking Not Working', slaHours: 8 },
    ],
  },
  {
    name: 'General Support',
    description: 'Anything that does not fit another category.',
    icon: 'MessageCircle',
    color: '#64748B',
    defaultPriority: TicketPriority.LOW,
    legacyCategory: TicketCategory.OTHER,
    subCategories: [
      { name: 'General Enquiry', slaHours: 24 },
      { name: 'Feedback', slaHours: 48 },
      { name: 'Partnership / Business', slaHours: 48 },
      { name: 'Other', slaHours: 24 },
    ],
  },
];

/** Fallback clocks, used whenever a sub-category does not pin its own SLA. */
export const DEFAULT_SLA_POLICIES: Array<{
  priority: TicketPriority;
  resolutionHours: number;
  firstResponseMinutes: number;
}> = [
  { priority: TicketPriority.URGENT, resolutionHours: 4, firstResponseMinutes: 15 },
  { priority: TicketPriority.HIGH, resolutionHours: 8, firstResponseMinutes: 30 },
  { priority: TicketPriority.MEDIUM, resolutionHours: 16, firstResponseMinutes: 60 },
  { priority: TicketPriority.LOW, resolutionHours: 24, firstResponseMinutes: 120 },
];

export const DEFAULT_ESCALATION_RULES: Array<{
  name: string;
  trigger: TicketEscalationTrigger;
  thresholdHours: number;
  escalateTo: TicketEscalationTarget;
  action: TicketEscalationAction;
  sortOrder: number;
}> = [
  {
    name: 'No Response — 12 Hours',
    trigger: TicketEscalationTrigger.NO_RESPONSE,
    thresholdHours: 12,
    escalateTo: TicketEscalationTarget.TEAM_LEAD,
    action: TicketEscalationAction.NOTIFY,
    sortOrder: 1,
  },
  {
    name: 'No Response — 24 Hours',
    trigger: TicketEscalationTrigger.NO_RESPONSE,
    thresholdHours: 24,
    escalateTo: TicketEscalationTarget.MANAGER,
    action: TicketEscalationAction.NOTIFY,
    sortOrder: 2,
  },
  {
    name: 'No Response — 48 Hours',
    trigger: TicketEscalationTrigger.NO_RESPONSE,
    thresholdHours: 48,
    escalateTo: TicketEscalationTarget.ADMIN,
    action: TicketEscalationAction.ESCALATE,
    sortOrder: 3,
  },
  {
    name: 'Pending Resolution — 3 Days',
    trigger: TicketEscalationTrigger.NO_RESOLUTION,
    thresholdHours: 72,
    escalateTo: TicketEscalationTarget.MANAGER,
    action: TicketEscalationAction.NOTIFY,
    sortOrder: 4,
  },
  {
    name: 'Pending Resolution — 5 Days',
    trigger: TicketEscalationTrigger.NO_RESOLUTION,
    thresholdHours: 120,
    escalateTo: TicketEscalationTarget.ADMIN,
    action: TicketEscalationAction.ESCALATE,
    sortOrder: 5,
  },
];

/**
 * Who hears about what, by default. The customer is deliberately left out of
 * the internal-workflow events (assignment, escalation, SLA) — those are the
 * desk's business, and pushing them at a patient reads as noise.
 */
export const DEFAULT_NOTIFICATION_SETTINGS: Array<{
  event: TicketNotificationEvent;
  notifyUser: boolean;
  notifyAgent: boolean;
  notifyTeamLead: boolean;
  notifyAdmin: boolean;
  channels: string[];
}> = [
  { event: TicketNotificationEvent.TICKET_CREATED, notifyUser: true, notifyAgent: true, notifyTeamLead: true, notifyAdmin: true, channels: ['PUSH', 'IN_APP'] },
  { event: TicketNotificationEvent.TICKET_ASSIGNED, notifyUser: false, notifyAgent: true, notifyTeamLead: true, notifyAdmin: true, channels: ['PUSH', 'IN_APP'] },
  { event: TicketNotificationEvent.STATUS_CHANGED, notifyUser: true, notifyAgent: true, notifyTeamLead: true, notifyAdmin: true, channels: ['PUSH', 'IN_APP'] },
  { event: TicketNotificationEvent.NEW_REPLY, notifyUser: true, notifyAgent: true, notifyTeamLead: true, notifyAdmin: true, channels: ['PUSH', 'IN_APP'] },
  { event: TicketNotificationEvent.ATTACHMENT_ADDED, notifyUser: true, notifyAgent: true, notifyTeamLead: true, notifyAdmin: true, channels: ['IN_APP'] },
  { event: TicketNotificationEvent.SLA_BREACH, notifyUser: false, notifyAgent: true, notifyTeamLead: true, notifyAdmin: true, channels: ['PUSH', 'IN_APP'] },
  { event: TicketNotificationEvent.TICKET_ESCALATED, notifyUser: false, notifyAgent: true, notifyTeamLead: true, notifyAdmin: true, channels: ['PUSH', 'IN_APP'] },
  { event: TicketNotificationEvent.TICKET_RESOLVED, notifyUser: true, notifyAgent: true, notifyTeamLead: false, notifyAdmin: true, channels: ['PUSH', 'IN_APP'] },
  { event: TicketNotificationEvent.TICKET_CLOSED, notifyUser: true, notifyAgent: true, notifyTeamLead: false, notifyAdmin: true, channels: ['PUSH', 'IN_APP'] },
];

export const DEFAULT_CANNED_RESPONSES: Array<{ title: string; body: string }> = [
  {
    title: 'Acknowledgement',
    body: 'Thank you for reaching out. We have received your request and our team is looking into it. We will update you shortly.',
  },
  {
    title: 'Need more details',
    body: 'To help us investigate this faster, could you please share the booking ID and, if possible, a screenshot of the issue?',
  },
  {
    title: 'Refund initiated',
    body: 'Your refund has been initiated. It usually reflects in your original payment method within 5-7 working days.',
  },
  {
    title: 'Staff replacement arranged',
    body: 'We are sorry about your experience. A replacement has been arranged and you will receive the updated visit details shortly.',
  },
  {
    title: 'Resolved',
    body: 'This has now been resolved. Please do reopen this ticket if the problem comes back — we are happy to look again.',
  },
];

/**
 * A ticket the customer must answer does not burn its SLA while it waits on
 * them, and a resolved/closed one has no clock at all.
 */
export const SLA_PAUSED_STATUSES = ['WAITING_FOR_USER'] as const;
export const SLA_STOPPED_STATUSES = ['RESOLVED', 'CLOSED'] as const;
