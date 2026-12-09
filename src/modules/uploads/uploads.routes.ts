import { Router } from 'express';
import { UploadsController } from './uploads.controller';
import { authenticate } from '../../middleware/auth.middleware';
import {
  upload,
  MAX_UPLOAD_BYTES,
  MAX_UPLOAD_LABEL,
  ALLOWED_UPLOAD_MIME_TYPES,
} from '../../middleware/upload.middleware';

const router = Router();

// What the API will accept. Public so a client can validate a file *before*
// spending the user's bandwidth pushing it, and so the apps stop hardcoding a
// number that can drift from the server's.
router.get('/limits', (_req, res) => {
  res.status(200).json({
    status: 'success',
    data: {
      maxBytes: MAX_UPLOAD_BYTES,
      maxLabel: MAX_UPLOAD_LABEL,
      allowedMimeTypes: ALLOWED_UPLOAD_MIME_TYPES,
    },
  });
});

// Upload a document
router.post(
  '/',
  authenticate,
  upload.single('file'),
  UploadsController.uploadDocument
);

// Public image viewer (redirects to a presigned URL) — usable in <img src>.
// Must be registered before the authenticated download route.
router.get(
  '/view',
  UploadsController.viewDocument
);

// Download a document via presigned URL
router.get(
  '/download',
  authenticate,
  UploadsController.downloadDocument
);

export default router;
