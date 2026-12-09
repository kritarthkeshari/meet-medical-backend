import { Router, type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import rateLimit from 'express-rate-limit';
import { Role } from '@prisma/client';
import { authenticate, restrictTo } from '../../middleware/auth.middleware';
import { validate } from '../../middleware/validate.middleware';
import { BadRequestError } from '../../utils/errors';
import { AiController as C } from './ai.controller';
import { MAX_PDF_BYTES } from './ai.pdf';
import * as S from './ai.schema';

/**
 * Docnity AI, mounted at /api/v1/ai.
 *
 *   /status, /chat, /conversations   the signed-in patient.
 *   /admin/*                         back office. restrictTo(ADMIN) lets a
 *                                    TEAM_MEMBER through as far as their role's
 *                                    "ai_assistant" grant allows (see
 *                                    access-control/modules.ts).
 */
const router = Router();

const pdfUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_PDF_BYTES, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (file.mimetype === 'application/pdf' || /\.pdf$/i.test(file.originalname)) cb(null, true);
    else cb(new BadRequestError('Only PDF files can be added to the knowledge base.'));
  },
});

/** Turns multer's own errors (e.g. file too large) into a 400. */
const uploadPdf = (req: Request, res: Response, next: NextFunction) => {
  pdfUpload.single('file')(req, res, (error: unknown) => {
    if (error instanceof multer.MulterError) {
      return next(new BadRequestError(error.code === 'LIMIT_FILE_SIZE' ? 'The PDF is larger than 10 MB.' : error.message));
    }
    next(error as Error | undefined);
  });
};

// A burst limit per patient on top of the daily cap in the chat service.
const chatLimiter = rateLimit({
  windowMs: 60_000,
  max: 12,
  keyGenerator: (req) => req.user?.id ?? req.ip ?? 'anonymous',
  standardHeaders: true,
  legacyHeaders: false,
  message: { status: 'error', code: 'AI_RATE_LIMIT', message: 'You are sending messages too quickly. Please wait a moment.' },
  validate: { keyGeneratorIpFallback: false },
});

// ── Admin ────────────────────────────────────────────────────────────────────
const admin = Router();
admin.use(authenticate, restrictTo(Role.ADMIN));
admin.get('/status', C.adminStatus);
admin.get('/settings', C.getSettings);
admin.put('/settings', validate(S.saveSettingsSchema), C.saveSettings);
admin.get('/documents', validate(S.listDocumentsSchema), C.listDocuments);
admin.post('/documents', uploadPdf, C.uploadDocument);
admin.get('/documents/:id', validate(S.idParamSchema), C.getDocument);
admin.patch('/documents/:id', validate(S.updateDocumentSchema), C.updateDocument);
admin.post('/documents/:id/reindex', validate(S.idParamSchema), C.reindexDocument);
admin.delete('/documents/:id', validate(S.idParamSchema), C.deleteDocument);
// Read-only previews: neither changes anything, so view-only roles may use them.
// Every patient chat, with what the patient said about their concern.
admin.get('/conversations', validate(S.adminConversationsSchema), C.adminConversations);
admin.get('/conversations/:id', validate(S.idParamSchema), C.adminConversation);
admin.post('/search', validate(S.searchSchema), C.search);
admin.post('/playground', validate(S.playgroundSchema), C.playground);
router.use('/admin', admin);

// ── Public ───────────────────────────────────────────────────────────────────
// Name and images only: the app shows them before sign-in, the website always.
router.get('/branding', C.branding);

// ── Patient ──────────────────────────────────────────────────────────────────
router.get('/status', authenticate, C.status);
router.post('/chat', authenticate, chatLimiter, validate(S.chatSchema), C.chat);
router.get('/conversations', authenticate, C.conversations);
router.get('/conversations/:id', authenticate, validate(S.idParamSchema), C.conversation);
router.delete('/conversations/:id', authenticate, validate(S.idParamSchema), C.deleteConversation);

export default router;
