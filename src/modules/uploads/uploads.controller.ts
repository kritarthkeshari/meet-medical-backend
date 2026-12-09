import { Request, Response, NextFunction } from 'express';
import { UploadsService } from './uploads.service';
import { logAudit } from '../../utils/logger';

export class UploadsController {
  /**
   * Handles multipart/form-data upload, uploads to S3, returns the key.
   */
  static async uploadDocument(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      if (!req.file) {
        res.status(400).json({ status: 'error', message: 'No file uploaded' });
        return;
      }

      if (req.file.size === 0 || req.file.buffer.length === 0) {
        res.status(400).json({ status: 'error', message: 'This file is empty. Please choose another file.' });
        return;
      }

      // Determine folder based on request body or default to 'general'
      const folder = req.body.folder || 'documents';
      
      const key = await UploadsService.uploadFile(
        req.file.buffer,
        req.file.mimetype,
        req.file.originalname,
        folder
      );

      const fileUrl = `${req.protocol}://${req.get('host')}/api/v1/uploads/view?key=${encodeURIComponent(key)}`;

      // The file is already in S3 by this point — never let bookkeeping turn a
      // successful upload into a 500 and orphan the object.
      try {
        logAudit('UPLOAD_FILE', req.user?.id ?? 'unknown', `Uploaded file to ${key}`, req.ip);
      } catch { /* non-fatal */ }

      res.status(201).json({
        status: 'success',
        message: 'File uploaded successfully',
        data: { key, fileUrl },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Public image viewer: given an S3 key, redirects to a short-lived presigned
   * URL so it can be used directly as an `<img src>` (no auth header needed).
   * Used for product/category images that are meant to be publicly visible.
   */
  static async viewDocument(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { key } = req.query;

      if (!key || typeof key !== 'string') {
        res.status(400).json({ status: 'error', message: 'File key is required as a query parameter' });
        return;
      }

      const signedUrl = await UploadsService.getPresignedUrl(key, 3600);

      // Let browsers/CDNs cache the redirect target briefly to cut S3 round-trips.
      res.set('Cache-Control', 'public, max-age=600');

      // helmet() defaults every response to Cross-Origin-Resource-Policy:
      // same-origin, which makes browsers refuse to render this image inside the
      // admin panel (a different origin: :3000 vs :5000). This route exists
      // precisely to be embedded cross-origin, so opt it back out.
      res.set('Cross-Origin-Resource-Policy', 'cross-origin');

      res.redirect(signedUrl);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Generates and redirects to a presigned URL for downloading the file.
   */
  static async downloadDocument(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { key } = req.query;

      if (!key || typeof key !== 'string') {
        res.status(400).json({ status: 'error', message: 'File key is required as a query parameter' });
        return;
      }

      const signedUrl = await UploadsService.getPresignedUrl(key);

      logAudit('DOWNLOAD_FILE', req.user!.id, `Generated presigned URL for ${key}`, req.ip);

      res.redirect(signedUrl);
    } catch (error) {
      next(error);
    }
  }
}
