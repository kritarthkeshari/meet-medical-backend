import { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { Role } from '@prisma/client';
import config from '../../config';
import logger from '../../utils/logger';
import {
  BookingCategory, Pause, PaymentChannel, SystemControl, SystemFeature, SystemState, effectiveMode, pauseInForce,
} from './system-control.service';

/**
 * The one gate in front of every API route, so the controls hold however a
 * request arrives — an old app build, a retry, a direct call — not just where
 * a screen happens to check. Paths here are relative to /api/v1.
 */

/**
 * Always reachable. Signing in is how an admin gets back in; support is how a
 * patient reaches someone during an outage; and money already on its way must
 * always be able to land, or a captured payment is lost during the shutdown.
 */
const ALWAYS_OPEN = [
  /^\/system(\/|$)/,
  /^\/auth(\/|$)/,
  /^\/admin(\/|$)/,
  /^\/tickets(\/|$)/,
  /^\/support(\/|$)/,
  /^\/website(\/|$)/,
  /^\/website-forms(\/|$)/,
  /^\/blog(\/|$)/,
  /^\/payments\/(webhook|verify|cancel-unpaid-service)$/,
  /^\/payments\/reconcile\//,
  /^\/patient\/wallet\/topup\/(verify|cancel)$/,
  /^\/memberships\/mine\/[^/]+\/(verify|reconcile)$/,
];

/** Taking on new work, which a doctor on an existing visit is not doing. */
const NEW_WORK = /\/(accept|approve)$/;

/** What a patient needs to follow a visit already under way. */
const ACTIVE_VISIT_READS = [/^\/bookings(\/|$)/, /^\/tracking(\/|$)/, /^\/doctor\/bookings(\/|$)/, /^\/nursing\/requests(\/|$)/, /^\/instant-visits(\/|$)/];

/** Routes that create a booking, and what kind of booking it is. */
function bookingCategory(req: Request): BookingCategory | null {
  if (req.method !== 'POST') return null;
  switch (req.path.replace(/\/+$/, '')) {
    case '/bookings': return (String(req.body?.serviceType ?? '') as BookingCategory) || 'ALL';
    case '/doctor/bookings': return 'DOCTOR_VISIT';
    case '/instant-visits': return 'INSTANT_HOME_VISIT';
    case '/nursing/requests': return 'NURSE_VISIT';
    case '/labs/book':
    case '/lab-orders': return 'LAB_TEST';
    case '/home-services/requests': return 'ALL';
    case '/pharmacy/order': return 'MEDICINE_ORDER';
    case '/equipment/rent': return 'MEDICAL_EQUIPMENT';
    default: return null;
  }
}

/** The ways a request is trying to pay, in any of the shapes the apps send. */
function paymentChannels(body: any): PaymentChannel[] {
  const found = new Set<PaymentChannel>();
  const add = (value: unknown) => {
    const method = String(value ?? '').toUpperCase();
    if (method === 'ONLINE' || method === 'QR') found.add('ONLINE');
    if (method === 'COD' || method === 'CASH') found.add('COD');
    if (method === 'WALLET') found.add('WALLET');
  };
  if (Array.isArray(body?.payments)) body.payments.forEach((p: any) => add(p?.method));
  add(body?.paymentMethod);
  add(body?.paymentMode);
  if (Number(body?.walletAmount) > 0) found.add('WALLET');
  return [...found];
}

const CHANNEL_NAME: Record<PaymentChannel, string> = {
  ALL: 'Payments', ONLINE: 'Online payment', COD: 'Cash on visit', WALLET: 'Docnity Wallet',
};

function roleOf(req: Request): Role | null {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) return null;
  try {
    return (jwt.verify(header.slice(7), config.JWT_SECRET) as { role?: Role }).role ?? null;
  } catch {
    return null;
  }
}

function refuse(
  res: Response,
  code: string,
  message: string,
  until: string | null,
  extra: Record<string, unknown> = {},
) {
  if (until) {
    const seconds = Math.ceil((new Date(until).getTime() - Date.now()) / 1000);
    if (seconds > 0) res.setHeader('Retry-After', String(seconds));
  }
  res.status(503).json({ status: 'error', code, message, until, ...extra });
}

function modeBlocks(req: Request, state: SystemState, role: Role | null): boolean {
  const mode = effectiveMode(state);
  if (mode === 'NORMAL') return false;
  const reading = req.method === 'GET' || req.method === 'HEAD';
  const { keepActiveVisits } = state.mode;
  if (keepActiveVisits && role === Role.STAFF && !NEW_WORK.test(req.path)) return false;
  if (mode === 'READ_ONLY') return !reading;
  return !(keepActiveVisits && reading && role === Role.PATIENT && ACTIVE_VISIT_READS.some((r) => r.test(req.path)));
}

function featureFor(req: Request): SystemFeature | null {
  if (req.method !== 'POST') return null;
  const path = req.path.replace(/\/+$/, '');
  if (path === '/auth/register' || /^\/auth\/phone-otp\/signup\//.test(path)) return 'SIGNUPS';
  if (path === '/coupons/validate' || path === '/coupons/redeem') return 'COUPONS';
  if (path === '/patient/wallet/topup/create-order') return 'WALLET_TOPUP';
  if (path === '/patient/wallet/withdraw') return 'WALLET_WITHDRAWAL';
  return null;
}

const FEATURE_NAME: Record<SystemFeature, string> = {
  SIGNUPS: 'New sign-ups', COUPONS: 'Coupons', WALLET_TOPUP: 'Adding money to the wallet', WALLET_WITHDRAWAL: 'Wallet withdrawals',
};

export async function systemGuard(req: Request, res: Response, next: NextFunction) {
  try {
    const state = await SystemControl.state();
    const role = roleOf(req);
    // Admin keeps every control during any incident, and support keeps talking
    // to patients. Each route still checks its own permissions.
    // Admin-panel team members too: their routes check their role's access.
    if (role === Role.ADMIN || role === Role.SUPPORT_AGENT || role === Role.TEAM_MEMBER) return next();

    const open = ALWAYS_OPEN.some((r) => r.test(req.path));

    if (!open && modeBlocks(req, state, role)) {
      const { title, reason, until } = state.mode;
      const mode = effectiveMode(state);
      return refuse(res, mode === 'SHUTDOWN' ? 'SYSTEM_SHUTDOWN' : 'SYSTEM_READ_ONLY',
        reason || title || 'Docnity is temporarily unavailable. Please try again shortly.', until, { title });
    }

    // Sign-ups are under /auth, which stays open for signing in.
    const feature = featureFor(req);
    if (feature && pauseInForce(state.features[feature])) {
      const pause = state.features[feature] as Pause;
      return refuse(res, 'FEATURE_PAUSED', pause.reason || `${FEATURE_NAME[feature]} are paused right now.`, pause.until, { feature });
    }

    if (open) return next();

    const channels = paymentChannels(req.body);
    const category = bookingCategory(req);
    if (category) {
      const pause = pauseInForce(state.categories.ALL) ? state.categories.ALL : state.categories[category];
      if (pauseInForce(pause)) {
        return refuse(res, 'BOOKINGS_PAUSED', pause?.reason || 'We are not taking new bookings for this service right now.', pause?.until ?? null, { category });
      }
      if (req.body?.couponCode && pauseInForce(state.features.COUPONS)) {
        const couponPause = state.features.COUPONS as Pause;
        return refuse(res, 'FEATURE_PAUSED', couponPause.reason || 'Coupons are paused right now. Please remove the coupon and try again.', couponPause.until, { feature: 'COUPONS' });
      }
    }

    // Paying: a new booking, a new gateway order, or spending wallet money.
    const path = req.path.replace(/\/+$/, '');
    const paying: PaymentChannel[] | null =
      category ? channels
        : req.method === 'POST' && (path === '/payments/create-order' || path === '/patient/wallet/topup/create-order' || path === '/memberships/checkout') ? ['ONLINE']
          : req.method === 'POST' && path === '/patient/wallet/redeem' ? ['WALLET']
            : req.method === 'POST' && path === '/subscriptions/subscribe' ? channels
              : null;
    if (paying) {
      const blocked: PaymentChannel | undefined = pauseInForce(state.payments.ALL)
        ? 'ALL'
        : paying.find((channel) => pauseInForce(state.payments[channel]));
      if (blocked) {
        const pause = state.payments[blocked] as Pause;
        return refuse(res, 'PAYMENT_PAUSED',
          pause.reason || `${CHANNEL_NAME[blocked]} is paused right now. Please choose another way to pay.`,
          pause.until, { method: blocked });
      }
    }
    return next();
  } catch (error) {
    // The gate must never be the outage.
    logger.error(`System guard failed open: ${(error as Error).message}`);
    return next();
  }
}
