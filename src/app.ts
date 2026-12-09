import providerRegistrationDraftRoutes from './modules/providers/provider-registration-draft.routes';
import { accountDeletionRoutes, adminDeletionRoutes } from './modules/account-deletion/account-deletion.routes';
import providerRequestsRoutes from './modules/providers/provider-requests.routes';
import providerCompletionRoutes from './modules/providers/provider-completion.routes';
import express from 'express';
import 'express-async-errors';
import rateLimit from 'express-rate-limit';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import errorHandler from './middleware/error.middleware';
import authRoutes from './modules/auth/auth.routes';
import userRoutes from './modules/users/users.routes';
import bookingRoutes from './modules/bookings/bookings.routes';
// import ambulanceRoutes from './modules/ambulance/ambulance.routes';
import doctorRoutes from './modules/doctor/doctor.routes';
import partnerDoctorRoutes from './modules/partner/doctor/partner-doctor.routes';
import { adminInstantVisitRoutes, doctorInstantVisitRoutes, patientInstantVisitRoutes } from './modules/instant-visit/instant-visit.routes';
import partnerNurseRoutes from './modules/partner/nurse/partner-nurse.routes';
import partnerPhysioRoutes from './modules/partner/physio/partner-physio.routes';
import partnerCaretakerRoutes from './modules/partner/caretaker/partner-caretaker.routes';
import nursingRoutes from './modules/nursing/nursing.routes';
import emrRoutes from './modules/emr/emr.routes';
import walletRoutes from './modules/wallet/wallet.routes';
import patientWalletRoutes from './modules/patientWallet/patient-wallet.routes';
import trackingRoutes from './modules/tracking/tracking.routes';
import reviewRoutes from './modules/reviews/reviews.routes';
import notificationsRoutes from './modules/notifications/notifications.routes';
import vendorsRoutes from './modules/vendors/vendors.routes';
import paymentsRoutes from './modules/payments/payments.routes';
import providerCollectionRoutes from './modules/payments/provider-collection.routes';
import pharmacyRoutes from './modules/pharmacy/pharmacy.routes';
import equipmentRoutes from './modules/equipment/equipment.routes';
import labsRoutes from './modules/labs/labs.routes';
import familyRoutes from './modules/family/family.routes';
import chatbotRoutes from './modules/chatbot/chatbot.routes';
import aiAssistantRoutes from './modules/ai-assistant/ai.routes';
// import whatsappRoutes from './modules/whatsapp/whatsapp.routes';
import subscriptionsRoutes from './modules/subscriptions/subscriptions.routes';
import crmRoutes from './modules/crm/crm.routes';
import referralsRoutes from './modules/referrals/referrals.routes';
import analyticsRoutes from './modules/analytics/analytics.routes';
import adminRoutes from './modules/admin/admin.routes';
import accessControlRoutes from './modules/access-control/access.routes';
import ticketsRoutes from './modules/tickets/tickets.routes';
import ticketDeskRoutes from './modules/tickets/ticket-desk.routes';
import uploadsRoutes from './modules/uploads/uploads.routes';
import mediaGalleryRoutes from './modules/media-gallery/media-gallery.routes';
import chatRoutes from './modules/chat/chat.routes';
import webrtcRoutes from './modules/webrtc/webrtc.routes';
import settingsRoutes from './modules/settings/settings.routes';
import appServicesRoutes from './modules/app-services/app-services.routes';
import couponsRoutes from './modules/coupons/coupons.routes';
import locationsRoutes from './modules/locations/locations.routes';
import websiteRoutes from './modules/website/website.routes';
import websiteFormsRoutes from './modules/website/forms.routes';
import blogRoutes from './modules/blog/blog.routes';
import franchiseRoutes from './modules/franchise/franchise.routes';
import membershipsRoutes from './modules/memberships/memberships.routes';
import labOrdersRoutes from './modules/lab-orders/lab-orders.routes';
import offersRoutes from './modules/offers/offers.routes';
import homeServicesRoutes from './modules/home-services/home-services.routes';
import adminNotificationRoutes from './modules/admin-notifications/admin-notifications.routes';
import providerMapRoutes from './modules/provider-map/provider-map.routes';
import providerAdminRoutes from './modules/providers/provider-admin.routes';
import providerTeamRoutes from './modules/providers/provider-team.routes';
import careTeamAdminRoutes from './modules/providers/care-team-admin.routes';
import radiusRoutes from './modules/radius/radius.routes';
import partnerDashboardRoutes from './modules/partner/dashboard/partner-dashboard.routes';
import { setupSwagger } from './utils/swagger';
import { systemGuard } from './modules/system/system-guard.middleware';
import { adminSystemRoutes, publicSystemRoutes } from './modules/system/system.routes';
import { NotFoundError } from './utils/errors';
import config from './config';
import { serviceShiftAdminRoutes, slotLockAdminRoutes } from './modules/scheduling/scheduling-admin.routes';

const app = express();

// The API sits behind nginx, which sets X-Forwarded-For. Without this Express
// reports the proxy's own address as req.ip, so express-rate-limit throws
// ERR_ERL_UNEXPECTED_X_FORWARDED_FOR on every request and — more importantly —
// would otherwise rate-limit all traffic as if it came from a single client.
// `1` = trust exactly one proxy hop (nginx); do not use `true`, which trusts a
// client-supplied header and lets anyone spoof their way past the limiter.
app.set('trust proxy', 1);

// Normalize accidentally concatenated or malformed client URLs (e.g. /api/v1/partner/doctorhttps://.../api/v1/...)
app.use((req, _res, next) => {
  if (req.url && /https?:\/\//i.test(req.url)) {
    const match = req.url.match(/https?:\/\/[^\/]+(\/.*)$/i);
    if (match && match[1]) {
      req.url = match[1];
    }
  }
  next();
});

// Security Middlewares
app.use(helmet());
app.use(cors({
  origin: true,
  credentials: true
}));

// Global Rate Limiting
//
// The website server fetches public pages and posts for every visitor, all from one
// address. Under the normal limit, a bot crawling the site would use up that shared
// allowance and real visitors' pages would fail, so those reads get a larger one.
const isPublicContentRead = (req: express.Request) =>
  req.method === 'GET' && /^\/v1\/(website|blog)\/public\//.test(req.path);

const rateLimitBase = {
  windowMs: 1 * 60 * 1000,
  message: { status: 'error', message: 'Too many requests, please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
};
app.use('/api', rateLimit({ ...rateLimitBase, max: 100, skip: (req) => isPublicContentRead(req as express.Request) }));
app.use('/api', rateLimit({ ...rateLimitBase, max: 2000, skip: (req) => !isPublicContentRead(req as express.Request) }));

// Body Parsers
// Location CSV import posts the whole file as JSON; give that one route room
// beyond the 100kb default (the route itself caps the CSV at 2 MB / 2000 rows).
app.use('/api/v1/admin/locations/import', express.json({ limit: '3mb' }));
// Room for a long blog post or page: their schemas allow up to 200,000
// characters of content, which the 100kb default refused with a bare 500, so
// the editor's save failed and the old text came back on reload.
app.use(express.json({
  limit: '2mb',
  verify: (req, res, buf) => {
    (req as any).rawBody = buf.toString();
  }
}));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));

// HTTP Request Logging
if (process.env.NODE_ENV === 'development') {
  app.use(morgan('dev'));
} else {
  app.use(morgan('combined'));
}

// Root Route
app.get('/', (req, res) => {
  res.send('Welcome to the DOCNITY Healthcare Service Management API');
});

// API Health Check
app.get('/health', (req, res) => {
  res.status(200).json({
    status: 'success',
    message: 'DOCNITY Health Service Management API is running normally.',
    timestamp: new Date(),
    uptime: process.uptime(),
  });
});

// Setup Swagger API Documentation
setupSwagger(app);

// Register Module Routes
// In front of every route, so the emergency controls hold however a request arrives.
app.use('/api/v1', systemGuard);
app.use('/api/v1/system', publicSystemRoutes);
app.use('/api/v1/admin/system', adminSystemRoutes);
app.use('/api/v1/auth', authRoutes);
app.use('/api/v1/users', userRoutes);
app.use('/api/v1/bookings', bookingRoutes);
// app.use('/api/v1/ambulance', ambulanceRoutes);
app.use('/api/v1/doctor', doctorRoutes);
app.use('/api/v1/instant-visits', patientInstantVisitRoutes);
app.use('/api/v1/partner/doctor/instant-visits', doctorInstantVisitRoutes);
app.use('/api/v1/admin/instant-visits', adminInstantVisitRoutes);
app.use('/api/v1/partner/doctor', partnerDoctorRoutes);
app.use('/api/v1/partner/nurse', partnerNurseRoutes);
app.use('/api/v1/partner/physio', partnerPhysioRoutes);
app.use('/api/v1/physio', partnerPhysioRoutes);
app.use('/physio', partnerPhysioRoutes);
app.use('/partner/physio', partnerPhysioRoutes);
app.use('/api/v1/partner/caretaker', partnerCaretakerRoutes);
app.use('/api/v1/nursing', nursingRoutes);
app.use('/api/v1/emr', emrRoutes);
app.use('/api/v1/wallet', walletRoutes);
// The patient wallet is a separate ledger from the provider payout wallet above.
app.use('/api/v1/patient/wallet', patientWalletRoutes);
app.use('/api/v1/tracking', trackingRoutes);
app.use('/api/v1/reviews', reviewRoutes);
app.use('/api/v1/notifications', notificationsRoutes);
app.use('/api/v1/vendors', vendorsRoutes);
app.use('/api/v1/payments', paymentsRoutes);
app.use('/api/v1/provider-collections', providerCollectionRoutes);
app.use('/api/v1/pharmacy', pharmacyRoutes);
app.use('/api/v1/equipment', equipmentRoutes);
app.use('/api/v1/labs', labsRoutes);
app.use('/api/v1/family', familyRoutes);
app.use('/api/v1/chatbot', chatbotRoutes);
app.use('/api/v1/ai', aiAssistantRoutes);
// app.use('/api/v1/whatsapp', whatsappRoutes);
app.use('/api/v1/subscriptions', subscriptionsRoutes);
app.use('/api/v1/crm', crmRoutes);
app.use('/api/v1/referrals', referralsRoutes);
app.use('/api/v1/analytics', analyticsRoutes);
app.use('/api/v1/admin/media', mediaGalleryRoutes);
app.use('/api/v1/admin/access', accessControlRoutes);
app.use('/api/v1/admin/slot-locks', slotLockAdminRoutes);
app.use('/api/v1/admin/service-shifts', serviceShiftAdminRoutes);
app.use('/api/v1/admin', adminRoutes);
app.use('/api/v1/tickets', ticketsRoutes);
// The support desk: the admin/agent side of the same tickets.
app.use('/api/v1/support', ticketDeskRoutes);
app.use('/api/v1/uploads', uploadsRoutes);
app.use('/api/v1/upload', uploadsRoutes); // Alias to handle singular /upload mismatch
app.use('/api/v1/chat', chatRoutes);
app.use('/api/v1/webrtc', webrtcRoutes);
app.use('/api/v1/settings', settingsRoutes);
app.use('/api/v1/app-services', appServicesRoutes);
app.use('/api/v1/coupons', couponsRoutes);
app.use('/api/v1/locations', locationsRoutes);
// Website management: custom pages, SEO settings, sitemap and redirects.
app.use('/api/v1/website', websiteRoutes);
app.use('/api/v1/website-forms', websiteFormsRoutes);
app.use('/api/v1/blog', blogRoutes);
app.use('/api/v1/franchise', franchiseRoutes);
// Website storefront.
app.use('/api/v1/memberships', membershipsRoutes);
app.use('/api/v1/lab-orders', labOrdersRoutes);
app.use('/api/v1/offers', offersRoutes);
app.use('/api/v1/home-services', homeServicesRoutes);
app.use('/api/v1/admin/notifications', adminNotificationRoutes);
app.use('/api/v1/admin/provider-map', providerMapRoutes);
app.use('/api/v1/admin/provider-requests', providerRequestsRoutes);
app.use('/api/v1/admin/providers', providerAdminRoutes);
app.use('/api/v1/admin/care-team', careTeamAdminRoutes);
app.use('/api/v1/providers', providerTeamRoutes);
app.use('/api/v1/radius', radiusRoutes);
app.use('/api/v1/partner/dashboard', partnerDashboardRoutes);
app.use('/api/v1/partner/profile-completion', providerCompletionRoutes);
app.use('/api/v1/partner/registration-draft', providerRegistrationDraftRoutes);

app.use('/api/v1/account/deletion-requests', accountDeletionRoutes);
app.use('/api/v1/admin/account-deletion-requests', adminDeletionRoutes);

// Fallback Route Handler (404)
app.use('*', (req, res, next) => {
  next(new NotFoundError(`Resource not found for ${req.method} ${req.originalUrl}`));
});

// Global Error Handler
app.use(errorHandler);

export default app;
