import dotenv from 'dotenv';
import path from 'path';
import { z } from 'zod';

// Load environmental variables from .env
dotenv.config({ path: path.join(__dirname, '../../.env') });

const envSchema = z.object({
  PORT: z.string().default('5000').transform((val) => parseInt(val, 10)),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  DATABASE_URL: z.string().url(),
  JWT_SECRET: z.string().min(8, 'JWT_SECRET must be at least 8 characters long'),
  JWT_EXPIRES_IN: z.string().default('7d'),
  ADMIN_PASSWORD_RESET_LOCK_HASH: z.string().optional(),
  ENCRYPTION_KEY: z.string().length(64, 'ENCRYPTION_KEY must be a 64-character hex string (32 bytes)'),
  FIREBASE_TYPE: z.string().optional(),
  FIREBASE_PROJECT_ID: z.string().optional(),
  FIREBASE_PRIVATE_KEY_ID: z.string().optional(),
  FIREBASE_PRIVATE_KEY: z.string().optional(),
  FIREBASE_CLIENT_EMAIL: z.string().optional(),
  FIREBASE_CLIENT_ID: z.string().optional(),
  FIREBASE_AUTH_URI: z.string().optional(),
  FIREBASE_TOKEN_URI: z.string().optional(),
  FIREBASE_AUTH_PROVIDER_X509_CERT_URL: z.string().optional(),
  FIREBASE_CLIENT_X509_CERT_URL: z.string().optional(),
  FIREBASE_UNIVERSE_DOMAIN: z.string().optional(),
  SMS_GATEWAY_API_KEY: z.string().optional(),
  WHATSAPP_API_KEY: z.string().optional(),
  // Temporary manual registration testing; codes are never included in API responses.
  LOG_PROVIDER_REGISTRATION_OTP: z.enum(['true', 'false']).default('false').transform(v => v === 'true'),
  LOG_USER_LOGIN_OTP: z.enum(['true', 'false']).default('false').transform(v => v === 'true'),
  USER_LOGIN_OTP_LOG_FALLBACK: z.enum(['true', 'false']).default('false').transform(v => v === 'true'),
  LOG_WHATSAPP_GATEWAY_RESPONSE: z.enum(['true', 'false']).default('true').transform(v => v === 'true'),
  // App-store review demo login. When BOTH are set, this one phone number logs
  // in with the fixed OTP and no WhatsApp message is sent. Leave both unset in
  // normal operation so no bypass exists. Use a real, dedicated demo number you
  // control; never a live customer's number.
  TEST_LOGIN_PHONE: z.string().optional(), // e.g. +919000000001
  TEST_LOGIN_OTP: z.string().regex(/^\d{6}$/, 'TEST_LOGIN_OTP must be 6 digits').optional(),
  BSMS_USER: z.string().optional(),
  BSMS_PASSWORD: z.string().optional(),
  BSMS_URL: z.string().url().default('https://bhashsms.com/api/sendmsgutil.php'),
  REDIS_URL: z.string().url().default('redis://localhost:6379'),
  // WebRTC relay. Served to the apps at runtime so TURN credentials can be
  // rotated or swapped without shipping a new build — the previous setup
  // hardcoded a provider that later stopped resolving, which required an
  // app release to fix while calls were broken.
  TURN_URLS: z.string().optional(), // comma-separated, e.g. turn:host:3478,turns:host:5349?transport=tcp
  TURN_USERNAME: z.string().optional(),
  TURN_CREDENTIAL: z.string().optional(),
  RAZORPAY_KEY_ID: z.string().optional(),
  RAZORPAY_KEY_SECRET: z.string().optional(),
  RAZORPAY_WEBHOOK_SECRET: z.string().optional(),
  // Explicit opt-in prevents a deploy from moving historical customer funds.
  BOOKING_AUTO_REFUNDS_ENABLED: z.enum(['true', 'false']).default('false').transform(v => v === 'true'),
  RAZORPAY_MODE: z.enum(['test', 'live']).default('test'),
  OPENAI_API_KEY: z.string().optional(),
  /// Docnity AI health assistant (RAG over admin-uploaded PDFs). Without a key
  /// the assistant reports itself as unavailable and the app keeps its local
  /// guide; nothing else depends on it.
  GEMINI_API_KEY: z.string().optional(),
  GEMINI_CHAT_MODEL: z.string().default('gemini-3.5-flash'),
  /// Tried in order when the chat model is overloaded, retired or returns
  /// nothing; comma-separated. (gemini-2.5-flash is retired for new keys.)
  GEMINI_FALLBACK_MODEL: z.string().default('gemini-3.5-flash-lite'),
  /// Optional Gemini 3 thinking level: minimal | low | medium | high. Lower is
  /// faster and cheaper; unset uses the model's default.
  GEMINI_THINKING_LEVEL: z.string().optional(),
  GEMINI_EMBEDDING_MODEL: z.string().default('gemini-embedding-2'),
  /// Fixed once documents are indexed: changing it needs a re-index of every
  /// document (and the pgvector index is rebuilt for the new size).
  AI_EMBEDDING_DIMENSIONS: z.string().default('768').transform((v) => parseInt(v, 10)),
  // Keep the care frontend available to Socket.IO even when a deployment's
  // existing CORS_ORIGINS environment variable predates this domain.
  CORS_ORIGINS: z.string().default('http://localhost:3000').transform((val) =>
    [...new Set([
      ...val.split(',').map(s => s.trim()).filter(Boolean),
      'https://care.docnity.in',
      'http://care.docnity.in',
      'https://www.care.docnity.in',
      'http://www.care.docnity.in',
    ])]),
  /// Where the public website lives. Canonical URLs, sitemap entries and the
  /// JSON-LD identifiers are all absolute and all built from this, so it seeds
  /// the SEO settings row on a fresh install rather than leaving a hardcoded
  /// domain to be discovered in production.
  SITE_URL: z.string().url().default('https://docnity.in'),
  /// Public base for uploaded media. Uploads are stored as bare S3 keys, and
  /// structured data has to carry absolute URLs, so the two are joined here.
  /// Web push for admin notifications, so an admin's phone is alerted with the
  /// browser closed or the screen locked. Generate a pair with
  /// `npx web-push generate-vapid-keys`; without them admins still get live
  /// in-panel and desktop alerts while the panel is open.
  VAPID_PUBLIC_KEY: z.string().optional(),
  VAPID_PRIVATE_KEY: z.string().optional(),
  /// Contact the push services can reach about this sender: a mailto: or https URL.
  VAPID_SUBJECT: z.string().optional(),
  MEDIA_CDN_BASE_URL: z.string().url().default('https://dwp5n84g9htzk.cloudfront.net'),
  S3_PUBLIC_BASE_URL: z
    .string()
    .url()
    .default('https://docnity-s3-bucket.s3.ap-south-1.amazonaws.com'),
}).superRefine((env, context) => {
  if (env.BOOKING_AUTO_REFUNDS_ENABLED && (!env.RAZORPAY_KEY_SECRET || !env.RAZORPAY_KEY_ID?.startsWith(`rzp_${env.RAZORPAY_MODE}_`))) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['BOOKING_AUTO_REFUNDS_ENABLED'],
      message: 'Automatic refunds require Razorpay credentials matching RAZORPAY_MODE.' });
  }
});

const envParseResult = envSchema.safeParse(process.env);

if (!envParseResult.success) {
  console.error('Environment configuration validation failed:');
  console.error(JSON.stringify(envParseResult.error.format(), null, 2));
  process.exit(1);
}

export const config = envParseResult.data;
export default config;
