import multer from 'multer';
import { Request } from 'express';

// Define memory storage for fast processing (no disk I/O), suitable for passing to AWS S3
const storage = multer.memoryStorage();

/**
 * Largest file the API accepts, in bytes.
 *
 * Exported so the limit, the rejection message and the `/uploads/limits`
 * endpoint can never drift apart — the message used to hardcode "5 MB" next to
 * a separately hardcoded limit.
 *
 * NOTE: the reverse proxy in front of this app enforces its own body cap
 * (`client_max_body_size`). If that is lower than this value, oversized uploads
 * are rejected by nginx with an HTML 413 before Express ever sees them, and no
 * message from here reaches the client. Keep them in step.
 */
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

/** "10 MB" — for user-facing copy. */
export const MAX_UPLOAD_LABEL = `${Math.round(MAX_UPLOAD_BYTES / (1024 * 1024))} MB`;

export const ALLOWED_UPLOAD_MIME_TYPES = [
  'image/jpeg',
  'image/jpg',
  'image/pjpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/heic',
  'image/heif',
  'image/bmp',
  'application/pdf',
];

export const ALLOWED_EXTENSIONS = [
  'jpg',
  'jpeg',
  'png',
  'webp',
  'gif',
  'heic',
  'heif',
  'bmp',
  'pdf',
];

// File filter to allow only specific types of files (images and PDFs)
const fileFilter = (req: Request, file: Express.Multer.File, cb: multer.FileFilterCallback) => {
  const mime = file.mimetype.toLowerCase();
  const ext = (file.originalname || '').split('.').pop()?.toLowerCase() || '';

  if (
    ALLOWED_UPLOAD_MIME_TYPES.includes(mime) ||
    ((mime === 'application/octet-stream' || mime === 'binary/octet-stream' || !mime) &&
      ALLOWED_EXTENSIONS.includes(ext))
  ) {
    cb(null, true);
  } else {
    cb(
      new Error(
        `Invalid file type "${file.mimetype}". Allowed: JPEG, PNG, WEBP, GIF, HEIC, BMP and PDF.`
      )
    );
  }
};

// Multer configuration
export const upload = multer({
  storage,
  fileFilter,
  limits: {
    fileSize: MAX_UPLOAD_BYTES,
  },
});
