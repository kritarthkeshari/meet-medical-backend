import { NextFunction, Request, Response, Router } from 'express';
import { z } from 'zod';
import { Role } from '@prisma/client';
import { authenticate, restrictTo } from '../../middleware/auth.middleware';
import validate from '../../middleware/validate.middleware';
import prisma from '../../utils/prisma';
import { BadRequestError, NotFoundError } from '../../utils/errors';
import { BOOKING_CATEGORIES, FESTIVE_THEMES, SystemControl, defaultState, featuredCouponProblem } from './system-control.service';
import { PlatformFees } from './platform-fees.service';

type Handler = (req: Request) => Promise<unknown>;
const send = (handler: Handler, status = 200) =>
  async (req: Request, res: Response, next: NextFunction) => {
    try { res.status(status).json({ status: 'success', data: await handler(req) }); }
    catch (error) { next(error); }
  };

// ─── Public: /api/v1/system ──────────────────────────────────────────────────
export const publicSystemRoutes = Router();

publicSystemRoutes.get('/status', validate(z.object({
  query: z.object({ audience: z.enum(['PATIENT', 'PROVIDER']).optional() }),
})), send((req) => SystemControl.publicStatus((req.query.audience as 'PATIENT' | 'PROVIDER') ?? 'PATIENT')));

publicSystemRoutes.get('/fees/quote', validate(z.object({
  query: z.object({
    serviceType: z.string().trim().min(2).max(40),
    amount: z.coerce.number().min(0).max(10_000_000),
  }),
})), send((req) => PlatformFees.quote(String(req.query.serviceType), Number(req.query.amount))));

// ─── Admin: /api/v1/admin/system ─────────────────────────────────────────────
export const adminSystemRoutes = Router();
adminSystemRoutes.use(authenticate, restrictTo(Role.ADMIN));

const actorOf = async (req: Request) => {
  const user = await prisma.user.findUnique({ where: { id: req.user!.id }, select: { name: true } });
  return { userId: req.user!.id, name: user?.name ?? null };
};

const when = z.string().datetime({ offset: true }).nullable().optional();
/** What patients are shown, so it has to say something. */
const reason = z.string().trim().min(5, 'Give a reason patients will understand (at least 5 characters).').max(500);
const future = (value: string | null | undefined) => !value || new Date(value).getTime() > Date.now();
const pauseBody = z.object({
  paused: z.boolean(),
  reason: reason.optional(),
  until: when,
}).refine((b) => !b.paused || !!b.reason, { message: 'A reason is required: patients are shown it.', path: ['reason'] })
  .refine((b) => future(b.until), { message: 'The end time must be in the future.', path: ['until'] });

adminSystemRoutes.get('/', send(async () => ({
  state: await SystemControl.state(),
  live: await SystemControl.publicStatus('ALL'),
  categories: BOOKING_CATEGORIES,
  featuredCouponIssue: (await SystemControl.featuredCoupon(await SystemControl.state())).issue,
})));

adminSystemRoutes.put('/mode', validate(z.object({ body: z.object({
  value: z.enum(['NORMAL', 'READ_ONLY', 'SHUTDOWN']),
  title: z.string().trim().max(100).optional(),
  reason: reason.optional(),
  from: when,
  until: when,
  keepActiveVisits: z.boolean().optional(),
  /** Typed by hand, so the biggest switch cannot be hit by accident. */
  confirm: z.string().optional(),
}).refine((b) => b.value === 'NORMAL' || !!b.reason, { message: 'A reason is required: patients are shown it.', path: ['reason'] })
  .refine((b) => b.value !== 'SHUTDOWN' || b.confirm === 'SHUTDOWN', { message: 'Type SHUTDOWN to confirm.', path: ['confirm'] })
  .refine((b) => future(b.until), { message: 'The end time must be in the future.', path: ['until'] })
  .refine((b) => !b.from || !b.until || new Date(b.from) < new Date(b.until), { message: 'The end must be after the start.', path: ['until'] }),
})), send(async (req) => {
  const b = req.body;
  return SystemControl.change(await actorOf(req), `MODE_${b.value}`, null, b.reason ?? null, (state) => {
    state.mode = b.value === 'NORMAL'
      ? defaultState().mode
      : {
        value: b.value, title: b.title ?? null, reason: b.reason, from: b.from ?? null, until: b.until ?? null,
        keepActiveVisits: b.keepActiveVisits ?? true,
      };
  });
}));

adminSystemRoutes.put('/payments/:channel', validate(z.object({
  params: z.object({ channel: z.enum(['ALL', 'ONLINE', 'COD', 'WALLET']) }),
  body: pauseBody,
})), send(async (req) => {
  const channel = req.params.channel as 'ALL' | 'ONLINE' | 'COD' | 'WALLET';
  const { paused, reason: why, until } = req.body;
  return SystemControl.change(await actorOf(req), paused ? 'PAYMENT_PAUSED' : 'PAYMENT_RESUMED', channel, why ?? null, (state) => {
    state.payments[channel] = { paused, reason: paused ? why : null, until: paused ? until ?? null : null };
  });
}));

adminSystemRoutes.put('/categories/:category', validate(z.object({
  params: z.object({ category: z.enum(BOOKING_CATEGORIES) }),
  body: pauseBody,
})), send(async (req) => {
  const category = req.params.category as (typeof BOOKING_CATEGORIES)[number];
  const { paused, reason: why, until } = req.body;
  return SystemControl.change(await actorOf(req), paused ? 'BOOKINGS_PAUSED' : 'BOOKINGS_RESUMED', category, why ?? null, (state) => {
    state.categories[category] = { paused, reason: paused ? why : null, until: paused ? until ?? null : null };
  });
}));

adminSystemRoutes.put('/features/:feature', validate(z.object({
  params: z.object({ feature: z.enum(['SIGNUPS', 'COUPONS', 'WALLET_TOPUP', 'WALLET_WITHDRAWAL']) }),
  body: pauseBody,
})), send(async (req) => {
  const feature = req.params.feature as 'SIGNUPS' | 'COUPONS' | 'WALLET_TOPUP' | 'WALLET_WITHDRAWAL';
  const { paused, reason: why, until } = req.body;
  return SystemControl.change(await actorOf(req), paused ? 'FEATURE_PAUSED' : 'FEATURE_RESUMED', feature, why ?? null, (state) => {
    state.features[feature] = { paused, reason: paused ? why : null, until: paused ? until ?? null : null };
  });
}));

const versionSchema = z.object({
  params: z.object({ platform: z.enum(['android', 'ios']) }),
  body: z.object({
    minBuild: z.coerce.number().int().min(0),
    latestBuild: z.coerce.number().int().min(0),
    storeUrl: z.string().trim().url().max(500).nullable().optional(),
    message: z.string().trim().max(300).nullable().optional(),
  }).refine((b) => b.latestBuild >= b.minBuild, { message: 'The latest build cannot be below the minimum.', path: ['latestBuild'] }),
});

adminSystemRoutes.put('/provider-app-version/:platform', validate(versionSchema), send(async (req) => {
  const platform = req.params.platform as 'android' | 'ios';
  const b = req.body;
  return SystemControl.change(await actorOf(req), 'PROVIDER_APP_VERSION_SET', platform, b.message ?? null, (state) => {
    state.providerAppVersion[platform] = { minBuild: b.minBuild, latestBuild: b.latestBuild, storeUrl: b.storeUrl ?? null, message: b.message ?? null };
  });
}));

adminSystemRoutes.put('/app-version/:platform', validate(versionSchema), send(async (req) => {
  const platform = req.params.platform as 'android' | 'ios';
  const b = req.body;
  return SystemControl.change(await actorOf(req), 'APP_VERSION_SET', platform, b.message ?? null, (state) => {
    state.appVersion[platform] = { minBuild: b.minBuild, latestBuild: b.latestBuild, storeUrl: b.storeUrl ?? null, message: b.message ?? null };
  });
}));

/** The coupon shown to every patient as a popup. */
adminSystemRoutes.put('/featured-coupon', validate(z.object({ body: z.object({
  enabled: z.boolean(),
  couponId: z.string().uuid().nullable().optional(),
}).refine((b) => !b.enabled || !!b.couponId, { message: 'Choose a coupon first.', path: ['couponId'] }) })), send(async (req) => {
  const { enabled, couponId } = req.body as { enabled: boolean; couponId?: string | null };
  let code: string | null = null;
  if (enabled) {
    const coupon = await prisma.coupon.findUnique({ where: { id: couponId! } });
    if (!coupon) throw new NotFoundError('Coupon not found');
    const problem = featuredCouponProblem(coupon);
    if (problem) throw new BadRequestError(problem);
    code = coupon.code;
  }
  return SystemControl.change(await actorOf(req), enabled ? 'FEATURED_COUPON_ON' : 'FEATURED_COUPON_OFF', code, null, (state) => {
    const current = state.featuredCoupon;
    state.featuredCoupon = enabled
      ? { enabled: true, couponId: couponId!, since: current.enabled && current.couponId === couponId ? current.since : new Date().toISOString() }
      : { ...current, enabled: false };
  });
}));

/** The festival on the patient app's home screen. Choosing one replaces the last. */
adminSystemRoutes.put('/festive-theme', validate(z.object({ body: z.object({
  theme: z.enum(FESTIVE_THEMES).nullable(),
}) })), send(async (req) => {
  const { theme } = req.body;
  return SystemControl.change(await actorOf(req), theme ? 'FESTIVE_THEME_ON' : 'FESTIVE_THEME_OFF', theme, null, (state) => {
    // Saving the festival already on is not a new run: nobody is greeted again.
    if (state.festiveTheme !== theme) state.festiveThemeSince = theme ? new Date().toISOString() : null;
    state.festiveTheme = theme;
  });
}));

/** One press to end an incident: everything back on. Versions, fees and the featured coupon and festive theme are not incident state. */
adminSystemRoutes.post('/all-clear', validate(z.object({ body: z.object({ reason: z.string().trim().max(500).optional() }).default({}) })),
  send(async (req) => SystemControl.change(await actorOf(req), 'ALL_CLEAR', null, req.body.reason ?? null, (state) => {
    state.mode = defaultState().mode;
    state.payments = {};
    state.categories = {};
    state.features = {};
  })));

// Notices.
const noticeFields = {
  title: z.string().trim().min(2).max(100),
  message: z.string().trim().min(2).max(1000),
  severity: z.enum(['INFO', 'WARNING', 'CRITICAL']),
  audience: z.enum(['ALL', 'PATIENT', 'PROVIDER']),
  dismissible: z.boolean(),
  linkUrl: z.string().trim().url().max(500).nullable(),
  startsAt: z.string().datetime({ offset: true }).nullable(),
  endsAt: z.string().datetime({ offset: true }).nullable(),
  isActive: z.boolean(),
};
const noticeId = z.object({ id: z.string().uuid() });
const noticeData = (body: any) => ({
  ...body,
  ...(body.startsAt !== undefined ? { startsAt: body.startsAt ? new Date(body.startsAt) : null } : {}),
  ...(body.endsAt !== undefined ? { endsAt: body.endsAt ? new Date(body.endsAt) : null } : {}),
});

adminSystemRoutes.get('/notices', send(() => prisma.systemNotice.findMany({ orderBy: { createdAt: 'desc' }, take: 50 })));
adminSystemRoutes.post('/notices', validate(z.object({ body: z.object({
  ...noticeFields,
  severity: noticeFields.severity.default('INFO'),
  audience: noticeFields.audience.default('ALL'),
  dismissible: noticeFields.dismissible.default(true),
  linkUrl: noticeFields.linkUrl.optional(),
  startsAt: noticeFields.startsAt.optional(),
  endsAt: noticeFields.endsAt.optional(),
  isActive: noticeFields.isActive.default(true),
}) })), send(async (req) => {
  const actor = await actorOf(req);
  const notice = await prisma.systemNotice.create({ data: { ...noticeData(req.body), createdById: actor.userId } });
  await SystemControl.audit(actor, 'NOTICE_CREATED', notice.id, notice.title, notice);
  return notice;
}, 201));
adminSystemRoutes.patch('/notices/:id', validate(z.object({ params: noticeId, body: z.object(noticeFields).partial().strict() })), send(async (req) => {
  if (!(await prisma.systemNotice.findUnique({ where: { id: req.params.id }, select: { id: true } }))) throw new NotFoundError('Notice not found.');
  const notice = await prisma.systemNotice.update({ where: { id: req.params.id }, data: noticeData(req.body) });
  await SystemControl.audit(await actorOf(req), 'NOTICE_UPDATED', notice.id, notice.title, notice);
  return notice;
}));
adminSystemRoutes.delete('/notices/:id', validate(z.object({ params: noticeId })), send(async (req) => {
  const notice = await prisma.systemNotice.findUnique({ where: { id: req.params.id } });
  if (!notice) throw new NotFoundError('Notice not found.');
  await prisma.systemNotice.delete({ where: { id: notice.id } });
  await SystemControl.audit(await actorOf(req), 'NOTICE_DELETED', notice.id, notice.title, notice);
  return { deleted: true };
}));

// Fees.
const SERVICE_TYPES = BOOKING_CATEGORIES.filter((c) => c !== 'ALL' && c !== 'INSTANT_HOME_VISIT') as string[];
const feeFields = {
  label: z.string().trim().min(2).max(60),
  chargeType: z.enum(['FLAT', 'PERCENT']),
  value: z.coerce.number().positive().max(100_000),
  serviceTypes: z.array(z.string().refine((s) => SERVICE_TYPES.includes(s), 'Unknown service')).max(12),
  freeAbove: z.coerce.number().positive().max(10_000_000).nullable(),
  maxAmount: z.coerce.number().positive().max(100_000).nullable(),
  startsAt: z.string().datetime({ offset: true }).nullable(),
  endsAt: z.string().datetime({ offset: true }).nullable(),
  isActive: z.boolean(),
};
const percentCapped = (b: { chargeType?: string; value?: number }) => b.chargeType !== 'PERCENT' || (b.value ?? 0) <= 100;

adminSystemRoutes.get('/fees', send(() => prisma.platformFee.findMany({ orderBy: [{ isActive: 'desc' }, { createdAt: 'asc' }] })));
adminSystemRoutes.get('/fees/quote', validate(z.object({ query: z.object({
  serviceType: z.string().trim().min(2).max(40),
  amount: z.coerce.number().min(0).max(10_000_000),
}) })), send((req) => PlatformFees.quote(String(req.query.serviceType), Number(req.query.amount))));
adminSystemRoutes.post('/fees', validate(z.object({ body: z.object({
  ...feeFields,
  chargeType: feeFields.chargeType.default('FLAT'),
  serviceTypes: feeFields.serviceTypes.default([]),
  freeAbove: feeFields.freeAbove.optional(),
  maxAmount: feeFields.maxAmount.optional(),
  startsAt: feeFields.startsAt.optional(),
  endsAt: feeFields.endsAt.optional(),
  isActive: feeFields.isActive.default(true),
}).refine(percentCapped, { message: 'A percentage fee cannot exceed 100%.', path: ['value'] }) })), send(async (req) => {
  const fee = await prisma.platformFee.create({ data: noticeData(req.body) });
  await SystemControl.audit(await actorOf(req), 'FEE_CREATED', fee.id, fee.label, fee);
  return fee;
}, 201));
adminSystemRoutes.patch('/fees/:id', validate(z.object({ params: noticeId, body: z.object(feeFields).partial().strict().refine(percentCapped, { message: 'A percentage fee cannot exceed 100%.', path: ['value'] }) })), send(async (req) => {
  if (!(await prisma.platformFee.findUnique({ where: { id: req.params.id }, select: { id: true } }))) throw new NotFoundError('Fee not found.');
  const fee = await prisma.platformFee.update({ where: { id: req.params.id }, data: noticeData(req.body) });
  await SystemControl.audit(await actorOf(req), 'FEE_UPDATED', fee.id, fee.label, fee);
  return fee;
}));
adminSystemRoutes.delete('/fees/:id', validate(z.object({ params: noticeId })), send(async (req) => {
  const fee = await prisma.platformFee.findUnique({ where: { id: req.params.id } });
  if (!fee) throw new NotFoundError('Fee not found.');
  // Bookings keep the fee lines they were charged; this only stops new charges.
  await prisma.platformFee.delete({ where: { id: fee.id } });
  await SystemControl.audit(await actorOf(req), 'FEE_DELETED', fee.id, fee.label, fee);
  return { deleted: true };
}));

// Who changed what.
adminSystemRoutes.get('/audit', validate(z.object({ query: z.object({
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
}) })), send(async (req) => {
  const page = Number(req.query.page ?? 1);
  const limit = Number(req.query.limit ?? 20);
  const [total, rows] = await Promise.all([
    prisma.systemControlAudit.count(),
    prisma.systemControlAudit.findMany({
      orderBy: { createdAt: 'desc' }, skip: (page - 1) * limit, take: limit,
      select: { id: true, actorName: true, action: true, target: true, reason: true, createdAt: true },
    }),
  ]);
  return { total, page, limit, entries: rows };
}));
