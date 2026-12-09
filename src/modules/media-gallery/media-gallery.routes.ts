import { Router, Request } from 'express';
import { rateLimit } from 'express-rate-limit';
import { Role } from '@prisma/client';
import { authenticate, restrictTo } from '../../middleware/auth.middleware';
import { MediaGalleryController } from './media-gallery.controller';

const router = Router();

router.use(authenticate, restrictTo(Role.ADMIN));

// Only wrong guesses count, per admin, so this slows a stolen session guessing
// the gallery password without getting in the way of normal use.
const passwordLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 8,
  skipSuccessfulRequests: true,
  requestWasSuccessful: (_req, res) => res.statusCode !== 403,
  keyGenerator: (req: Request) => `media-gallery:${req.user?.id ?? 'unknown'}`,
  standardHeaders: true,
  legacyHeaders: false,
  message: { status: 'error', code: 'MEDIA_TOO_MANY_ATTEMPTS', message: 'Too many password attempts. Please wait 15 minutes and try again.' },
});

router.get('/folders', MediaGalleryController.listFolders);
router.post('/unlock', passwordLimit, MediaGalleryController.unlock);
router.get('/files', MediaGalleryController.listFiles);
router.get('/file-url', MediaGalleryController.fileUrl);
router.post('/references', MediaGalleryController.references);
router.post('/delete', passwordLimit, MediaGalleryController.deleteFiles);

export default router;
