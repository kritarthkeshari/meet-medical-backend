/**
 * Admin-panel access control: the single source of truth for
 *   1. which modules exist (what a role can be granted),
 *   2. the predefined (system) roles,
 *   3. which API endpoints belong to which module.
 *
 * Rules of the model
 * - Role.ADMIN is the super admin: every module, plus delete, plus the
 *   administrator-only areas (System Control, Roles & Access).
 * - Role.TEAM_MEMBER gets, per module, NONE / READ / WRITE from its AccessRole.
 *   READ allows GET requests; WRITE allows everything else short of deleting a
 *   record: creating, editing, and linking or unlinking things (a link row
 *   removed through an edit is an edit, not a delete).
 * - Deleting (every DELETE request, and the few deletes sent as POST, listed
 *   below) needs WRITE on the module *and* the role's canDelete grant. A role
 *   may also cap deletes per member per day (dailyDeleteLimit; null = no cap),
 *   enforced in delete-quota.ts.
 * - System Control and Roles & Access are ADMIN only; no grant reaches them.
 * - Fail closed: an admin endpoint with no rule here is ADMIN-only. The test
 *   tests/access-control/coverage.test.ts lists any endpoint that has no rule.
 *
 * The admin app keeps a copy of MODULES and SYSTEM_ROLES (src/lib/access.ts in
 * docnity-admin); keep the keys in step.
 */
import type { Request } from 'express';

export const ACCESS_LEVELS = ['NONE', 'READ', 'WRITE'] as const;
export type AccessLevel = (typeof ACCESS_LEVELS)[number];
export type Required = 'READ' | 'WRITE' | 'DELETE';

export const MODULES = [
  { key: 'dashboard', group: 'Operations', label: 'Dashboard & Analytics', description: 'Platform overview, charts and analytics.' },
  { key: 'bookings', group: 'Operations', label: 'Bookings & Instant Visits', description: 'All service bookings, assignment, status changes and instant home visits.' },
  { key: 'locations', group: 'Operations', label: 'Locations', description: 'Serviceable cities, areas and which services run where.' },
  { key: 'patients', group: 'People', label: 'Patients', description: 'Patient accounts and health records.' },
  { key: 'providers', group: 'People', label: 'Providers & Care Team', description: 'Doctors, nurses and other providers, provider requests, live provider map and radius requests.' },
  { key: 'account_deletion', group: 'People', label: 'Account Deletion Requests', description: 'Review requests from users to delete their account.' },
  { key: 'services', group: 'Services & Clinical', label: 'Services & Catalogue', description: 'Service categories, home-care services, specialities and symptoms.' },
  { key: 'labs', group: 'Services & Clinical', label: 'Lab Management', description: 'Lab tests, packages, categories, lab bookings and reports.' },
  { key: 'pharmacy', group: 'Services & Clinical', label: 'Pharmacy', description: 'Medicines, categories, suppliers and purchases.' },
  { key: 'ai_assistant', group: 'Services & Clinical', label: 'AI Health Assistant', description: 'The Docnity AI knowledge base (PDF sources), its settings and the test playground.' },
  { key: 'finance', group: 'Finance & Growth', label: 'Wallets & Payments', description: 'Platform wallet, payouts, payments, refunds and customer wallets.' },
  { key: 'marketing', group: 'Finance & Growth', label: 'Coupons & Referrals', description: 'Coupons, offers and the referral programme.' },
  { key: 'subscriptions', group: 'Finance & Growth', label: 'Care Subscriptions', description: 'Care plans and their prices, offers, subscribers, manual assignment, care teams, visits and reports.' },
  { key: 'support', group: 'CRM & Support', label: 'Tickets & Complaints', description: 'The support desk: tickets, agents, SLAs and support settings.' },
  { key: 'crm', group: 'CRM & Support', label: 'Leads (CRM)', description: 'Leads, lead activity and capture settings.' },
  { key: 'reviews', group: 'CRM & Support', label: 'Ratings & Reviews', description: 'Moderate patient ratings and reviews.' },
  { key: 'notifications', group: 'CRM & Support', label: 'Notifications', description: 'Admin notification inbox, notification rules and push notifications.' },
  { key: 'app', group: 'App, Website & Media', label: 'App Management', description: 'The app home screen: instant booking and service sliders.' },
  { key: 'website', group: 'App, Website & Media', label: 'Website Management', description: 'Custom pages, blog, sitemap, footer links and SEO defaults.' },
  { key: 'website_submissions', group: 'App, Website & Media', label: 'Website Submissions', description: 'Applications, enquiries and callback requests submitted through website forms.' },
  { key: 'newsletter', group: 'App, Website & Media', label: 'Newsletter Subscribers', description: 'Newsletter subscribers, signup sources and subscription status.' },
  { key: 'media', group: 'App, Website & Media', label: 'Media Gallery', description: 'The shared image and file library.' },
] as const;

export type ModuleKey = (typeof MODULES)[number]['key'];
export type Permissions = Partial<Record<ModuleKey, AccessLevel>>;
/** A role's delete grant: may its members delete, and how many times a day (null = no cap). */
export interface DeleteGrant { canDelete: boolean; dailyDeleteLimit: number | null }
export const NO_DELETE: DeleteGrant = { canDelete: false, dailyDeleteLimit: null };
export const MAX_DAILY_DELETE_LIMIT = 10000;

/** Keeps a stored grant sane: no cap unless a positive whole number. */
export function normalizeDeleteGrant(input: { canDelete?: unknown; dailyDeleteLimit?: unknown } | null | undefined): DeleteGrant {
  const canDelete = input?.canDelete === true;
  const raw = input?.dailyDeleteLimit;
  const limit = typeof raw === 'number' && Number.isInteger(raw) && raw > 0 ? Math.min(raw, MAX_DAILY_DELETE_LIMIT) : null;
  return { canDelete, dailyDeleteLimit: canDelete ? limit : null };
}
export const MODULE_KEYS = MODULES.map((m) => m.key) as ModuleKey[];

/** Areas no role can be granted; shown in the role editor as "Super admin only". */
export const ADMIN_ONLY_AREAS = [
  { key: 'system', label: 'System Control', description: 'Maintenance mode, kill switches, fees and app versions.' },
  { key: 'access', label: 'Roles & Access', description: 'Creating roles and admin-panel team members.' },
] as const;

/**
 * The roles every install starts with. Created once if missing; after that an
 * admin may edit them like any role (and reset them to these defaults).
 */
export const SYSTEM_ROLES: { systemKey: string; name: string; description: string; permissions: Permissions }[] = [
  {
    systemKey: 'support_agent',
    name: 'Support Agent',
    description: 'Works the support desk and leads; can look up patients and bookings.',
    permissions: {
      support: 'WRITE', crm: 'WRITE', patients: 'READ', bookings: 'READ',
      account_deletion: 'READ', reviews: 'READ', notifications: 'READ',
    },
  },
  {
    systemKey: 'content_editor',
    name: 'Content Editor',
    description: 'Edits the website: pages, blog, SEO and media.',
    permissions: { website: 'WRITE', media: 'WRITE', services: 'READ', notifications: 'READ' },
  },
  {
    systemKey: 'service_manager',
    name: 'Service Manager',
    description: 'Runs the service catalogue, labs, pharmacy, locations and bookings.',
    permissions: {
      dashboard: 'READ', bookings: 'WRITE', services: 'WRITE', app: 'WRITE', labs: 'WRITE', pharmacy: 'WRITE',
      locations: 'WRITE', providers: 'READ', media: 'WRITE', notifications: 'READ',
    },
  },
];

/** Keeps only known modules and valid levels; anything else becomes NONE (omitted). */
export function normalizePermissions(input: unknown): Permissions {
  const out: Permissions = {};
  if (!input || typeof input !== 'object') return out;
  for (const key of MODULE_KEYS) {
    const level = (input as Record<string, unknown>)[key];
    if (level === 'READ' || level === 'WRITE') out[key] = level;
  }
  return out;
}

const rank: Record<AccessLevel, number> = { NONE: 0, READ: 1, WRITE: 2 };
export function grants(permissions: Permissions, module: ModuleKey, needed: 'READ' | 'WRITE'): boolean {
  return rank[permissions[module] ?? 'NONE'] >= rank[needed];
}

// ---------------------------------------------------------------------------
// Endpoint → module map
// ---------------------------------------------------------------------------

interface ApiRule {
  /** Matched against the full path, e.g. /api/v1/admin/bookings/123. */
  pattern: RegExp;
  modules: ModuleKey[];
  methods?: string[];
  /** Overrides the level implied by the HTTP method. */
  level?: Required;
  /** Marks a POST/PATCH as a delete (e.g. a bulk "trash"). */
  deletes?: (req: Pick<Request, 'body'>) => boolean;
}

/**
 * How many records one delete request removes, for the daily cap: the length
 * of an `ids` / `keys` list when the request carries one, otherwise 1.
 */
export function deleteCount(req: Pick<Request, 'body'>): number {
  const body = req.body as Record<string, unknown> | undefined;
  for (const key of ['ids', 'keys']) {
    const list = body?.[key];
    if (Array.isArray(list) && list.length > 0) return list.length;
  }
  return 1;
}

/** Media lookups are needed by every module that picks an image. */
const MEDIA_USERS: ModuleKey[] = ['media', 'website', 'app', 'services', 'labs', 'pharmacy', 'providers', 'marketing', 'notifications', 'support', 'crm'];

const p = (s: string) => new RegExp(`^/api/v1${s}(/|$)`);

/** First match wins, so specific rules come before general ones. */
export const API_RULES: ApiRule[] = [
  // Personal actions: reading your own inbox or registering this browser for push.
  { pattern: p('/admin/notifications/(read|read-all|unread-count|push/subscribe|push/unsubscribe|push/public-key)'), modules: ['notifications'], level: 'READ' },
  { pattern: p('/admin/notifications/delete'), modules: ['notifications'], level: 'DELETE' },
  { pattern: p('/admin/notifications'), modules: ['notifications'] },
  { pattern: p('/notifications/custom'), modules: ['notifications'] },

  { pattern: p('/support/agents/me'), modules: ['support'], level: 'READ' },
  { pattern: p('/support'), modules: ['support'] },
  { pattern: p('/admin/tickets'), modules: ['support'] },
  { pattern: p('/crm'), modules: ['crm'] },

  { pattern: /^\/api\/v1\/admin\/bookings\/?$/, methods: ['GET'], modules: ['bookings', 'dashboard'] },
  { pattern: p('/admin/bookings'), modules: ['bookings'] },
  { pattern: p('/admin/instant-visits'), modules: ['bookings'] },
  // Closed dates / time windows for bookings.
  { pattern: p('/admin/slot-locks'), modules: ['bookings'] },
  { pattern: p('/bookings'), modules: ['bookings'] },
  { pattern: p('/doctor/bookings'), modules: ['bookings'] },
  { pattern: p('/nursing/requests'), modules: ['bookings'] },
  { pattern: p('/analytics'), modules: ['dashboard'] },

  // The user list feeds the dashboard, the patient list and the staff lists.
  { pattern: /^\/api\/v1\/admin\/users\/?$/, methods: ['GET'], modules: ['patients', 'providers', 'dashboard'] },
  { pattern: p('/admin/users/[^/]+/verify'), modules: ['patients', 'providers'] },
  { pattern: p('/admin/users'), modules: ['patients'] },
  { pattern: p('/admin/patient-wallets'), modules: ['finance'] },

  { pattern: p('/admin/(staff|staff-document|vendors|provider-profiles|providers|provider-requests|provider-map|care-team)'), modules: ['providers'] },
  { pattern: p('/radius/admin'), modules: ['providers'] },
  { pattern: p('/users/staff'), modules: ['providers'] },
  { pattern: p('/admin/account-deletion-requests'), modules: ['account_deletion'] },

  // App Management (sidebar: App - Website & Media) is its own module.
  { pattern: p('/app-services/instant-booking'), modules: ['app'] },
  { pattern: p('/settings/admin/service-sliders'), modules: ['app'] },
  { pattern: p('/app-services'), modules: ['services'] },
  { pattern: p('/admin/(nursing-services|speciality|symptom)'), modules: ['services'] },
  // Duration-care shifts and their pricing.
  { pattern: p('/admin/service-shifts'), modules: ['services'] },
  { pattern: p('/settings/admin/pricing'), modules: ['services'] },
  // Emergency Safety Check shown before a Doctor Home Visit.
  { pattern: p('/settings/admin/emergency-safety-check'), modules: ['services'] },
  { pattern: p('/settings/admin/payment'), modules: ['finance'] },
  { pattern: p('/labs'), modules: ['labs'] },
  // Docnity AI: knowledge-base PDFs and settings. Searching the index and the
  // playground change nothing, so view-only roles may use them.
  { pattern: p('/ai/admin/(search|playground)'), modules: ['ai_assistant'], level: 'READ' },
  { pattern: p('/ai/admin'), modules: ['ai_assistant'] },
  { pattern: p('/pharmacy'), modules: ['pharmacy'] },
  // The service editor reads a service's areas, their prices and the area list
  // to show them. A role that may edit services needs these reads: without
  // them the editor opened with no areas, and saving wiped the service's areas
  // and package area prices. Changing areas themselves stays with Locations.
  { pattern: p('/locations/admin/(services|service-link-counts)'), methods: ['GET'], modules: ['services', 'locations'] },
  { pattern: p('/admin/locations'), methods: ['GET'], modules: ['locations', 'services'] },
  { pattern: p('/(admin/locations|locations/admin)'), modules: ['locations'] },

  { pattern: p('/admin/(wallet|razorpay-payments|config)'), modules: ['finance'] },
  { pattern: p('/wallet/payouts'), modules: ['finance'] },
  // Care plans, offers, subscribers, care teams, visits and reports.
  // A price quote changes nothing, so view-only roles may preview prices.
  { pattern: p('/subscriptions/admin/quote'), modules: ['subscriptions'], level: 'READ' },
  { pattern: p('/subscriptions/admin'), modules: ['subscriptions'] },
  { pattern: p('/(coupons|referrals|offers)/admin'), modules: ['marketing'] },
  // Website storefront.
  { pattern: p('/memberships/admin'), modules: ['subscriptions'] },
  { pattern: p('/lab-orders/admin'), modules: ['labs'] },
  { pattern: p('/home-services/admin/requests'), modules: ['bookings'] },
  { pattern: p('/home-services/admin'), modules: ['services'] },
  { pattern: p('/reviews/admin'), modules: ['reviews'] },

  { pattern: p('/website/services'), modules: ['website', 'services'] },
  { pattern: p('/website/pages/[^/]+/permanent'), modules: ['website'], level: 'DELETE' },
  { pattern: p('/website/pages/bulk'), modules: ['website'], deletes: (req) => ['TRASH', 'DELETE'].includes(String(req.body?.action)) },
  // Form inboxes are independent from website content editing.
  { pattern: p('/website-forms/submissions'), modules: ['website_submissions'] },
  { pattern: p('/website-forms/newsletter'), modules: ['newsletter'] },
  { pattern: p('/(website|blog)'), modules: ['website'] },

  { pattern: p('/admin/media/delete'), modules: ['media'], level: 'DELETE' },
  { pattern: p('/admin/media/unlock'), modules: MEDIA_USERS, level: 'READ' },
  { pattern: p('/admin/media'), modules: MEDIA_USERS },
];

/** Paths only ADMIN may use. Listed so the coverage test can tell them from forgotten ones. */
export const ADMIN_ONLY_PATTERNS: RegExp[] = [p('/admin/system'), p('/admin/access'), p('/admin/provider-accounts')];

/**
 * For socket rooms, which have no URL to check: may this user see the live
 * feed of a module? ADMIN always; a TEAM_MEMBER when their role grants READ.
 */
export function canWatch(
  user: { role: string; access?: { permissions: Permissions } } | undefined,
  module: ModuleKey,
): boolean {
  if (!user) return false;
  if (user.role === 'ADMIN') return true;
  return user.role === 'TEAM_MEMBER' && !!user.access && grants(user.access.permissions, module, 'READ');
}

export type AccessDecision =
  | { allowed: true; module: ModuleKey; level: Required }
  | { allowed: false; reason: 'DELETE' | 'ADMIN_ONLY' | 'NO_ACCESS'; message: string; module?: ModuleKey };

export function requiredFor(req: Pick<Request, 'method' | 'body'>, rule?: ApiRule): Required {
  if (rule?.level) return rule.level;
  if (rule?.deletes?.(req)) return 'DELETE';
  const m = req.method.toUpperCase();
  if (m === 'DELETE') return 'DELETE';
  return m === 'GET' || m === 'HEAD' || m === 'OPTIONS' ? 'READ' : 'WRITE';
}

export function findRule(method: string, path: string): ApiRule | undefined {
  const clean = path.split('?')[0].replace(/\/+$/, '') || '/';
  return API_RULES.find((r) => r.pattern.test(clean) && (!r.methods || r.methods.includes(method.toUpperCase())));
}

/**
 * Decides whether a TEAM_MEMBER with these permissions may make this request.
 * A delete also needs the role's delete grant; the daily cap is checked
 * separately (delete-quota.ts) because it needs the database.
 */
export function decide(
  req: Pick<Request, 'method' | 'body'> & { path: string },
  permissions: Permissions,
  grant: DeleteGrant = NO_DELETE,
): AccessDecision {
  const rule = findRule(req.method, req.path);
  const needed = requiredFor(req, rule);
  if (!rule) {
    return { allowed: false, reason: 'ADMIN_ONLY', message: 'This area is for super admins only.' };
  }
  if (needed === 'DELETE' && !grant.canDelete) {
    return { allowed: false, reason: 'DELETE', message: 'Your role cannot delete. Ask a super admin to remove this.' };
  }
  // Deleting is changing: it also needs View & edit on the module.
  const level = needed === 'DELETE' ? 'WRITE' : needed;
  const granted = rule.modules.find((m) => grants(permissions, m, level));
  if (granted) return { allowed: true, module: granted, level: needed };
  const label = MODULES.find((m) => m.key === rule.modules[0])?.label ?? rule.modules[0];
  return {
    allowed: false,
    reason: 'NO_ACCESS',
    module: rule.modules[0],
    message: level === 'WRITE' && rule.modules.some((m) => grants(permissions, m, 'READ'))
      ? `Your role can view ${label} but not change it.`
      : `Your role does not include access to ${label}.`,
  };
}
