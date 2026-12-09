import { Request, Response, NextFunction } from 'express';
import { onSystemError } from '../modules/admin-notifications/admin-notifications.hooks';
import { AppError } from '../utils/errors';
import logger from '../utils/logger';
import config from '../config';
import { MAX_UPLOAD_BYTES, MAX_UPLOAD_LABEL } from './upload.middleware';

export function errorHandler(
  err: Error,
  req: Request,
  res: Response,
  next: NextFunction
): void {
  // If headers already sent, delegate to default express error handler
  if (res.headersSent) {
    return next(err);
  }

  let statusCode = 500;
  let message = 'Something went wrong';
  let errors: any = undefined;

  // Handle custom AppError
  if (err instanceof AppError) {
    statusCode = err.statusCode;
    message = err.message;
    // Admin access refusals carry a code the admin app reacts to.
    const code = (err as AppError & { code?: unknown }).code;
    if (code === 'ROLE_ACCESS_DENIED' || code === 'ADMIN_DELETE_ONLY' || code === 'DELETE_LIMIT_REACHED' || code === 'PORTAL_ACCESS_DENIED') errors = { code };
    // A doctor slot taken at booking time carries the other free slots and
    // doctors, so the app can offer them without another round trip.
    if (code === 'SLOT_TAKEN') errors = { code, ...((err as AppError & { details?: object }).details ?? {}) };
    // A locked date/slot, or a care price that moved since checkout, carries
    // what the app needs to show the patient (the lock, or the new quote).
    // A provider of the other gender than the patient asked for: the admin app
    // reads the preference to offer an explicit override.
    if (code === 'SLOT_LOCKED' || code === 'PRICE_CHANGED' || code === 'STAFF_GENDER_MISMATCH') errors = { code, ...((err as AppError & { details?: object }).details ?? {}) };
  } else if ((err as any)?.name === 'MulterError') {
    // Upload rejections are the caller's problem, not a server fault. Without
    // this they surfaced as a bare 500 "Something went wrong", which made an
    // oversized or unsupported file impossible to distinguish from an outage.
    const code = (err as any).code as string;
    switch (code) {
      case 'LIMIT_FILE_SIZE':
        // 413 is the honest status for an oversized body, and it lets clients
        // recognise the case without string-matching the message.
        statusCode = 413;
        message = `That file is too large. The maximum upload size is ${MAX_UPLOAD_LABEL}. Please compress it or choose a smaller file.`;
        errors = { code: 'FILE_TOO_LARGE', maxBytes: MAX_UPLOAD_BYTES, maxLabel: MAX_UPLOAD_LABEL };
        break;
      case 'LIMIT_UNEXPECTED_FILE':
        statusCode = 400;
        message = `Unexpected file field "${(err as any).field}". Upload the file under the field name "file".`;
        break;
      case 'LIMIT_FILE_COUNT':
        statusCode = 400;
        message = 'Too many files in one request.';
        break;
      default:
        statusCode = 400;
        message = err.message || 'File upload failed.';
    }
  } else if ((err as any)?.type === 'entity.too.large') {
    // A JSON body over the parser's limit. Said plainly, so an editor's save
    // fails visibly instead of as an unexplained server error.
    statusCode = 413;
    message = 'This is too large to save in one go. Shorten the content or move large images to the media gallery.';
    errors = { code: 'PAYLOAD_TOO_LARGE' };
  } else if ((err as any)?.type === 'entity.parse.failed') {
    statusCode = 400;
    message = 'The request body is not valid JSON.';
  } else if (/^Invalid file type/i.test(err.message || '')) {
    // Thrown by the multer fileFilter.
    statusCode = 400;
    message = err.message;
  }

  if ((err as any).code === 'P2002') {
    statusCode = 409;
    const target = (err as any).meta?.target;
    message = Array.isArray(target) && target.some((field: string) => ['phone', 'email'].includes(field))
      ? 'These details are already registered. Please use a unique mobile number and email.'
      : 'A record with these details already exists.';
  }

  if (['P1001', 'P1002', 'P1008', 'P1017', 'P2024'].includes((err as any)?.code)) {
    statusCode = 503;
    message = 'The service is temporarily busy. Please try again shortly.';
  }

  // Log error using our winston logger
  logger.error(
    `${req.method} ${req.originalUrl} - Status: ${statusCode} - Error: ${err.message}`
  );
  if (statusCode === 500) {
    logger.error(err.stack || '');
  }

  // Only genuine server faults reach the back office. A 4xx is a client
  // mistake the client was already told about, and reporting those would bury
  // the one real outage under thousands of bad requests.
  if (statusCode >= 500) {
    onSystemError({ method: req.method, path: req.originalUrl, message: err.message, status: statusCode, error: err });
  }

  res.status(statusCode).json({
    status: 'error',
    message,
    // `errors` was assembled above but never sent, so a client had only the
    // prose to go on. Machine-readable detail (e.g. FILE_TOO_LARGE + the byte
    // cap) lets the apps react without string-matching.
    ...(errors !== undefined && { errors }),
    ...(config.NODE_ENV === 'development' && { stack: err.stack }),
  });
}

export default errorHandler;
