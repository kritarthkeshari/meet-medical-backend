import { NextFunction, Request, Response } from 'express';

import { LabReportsService, type UploadedFile } from './lab-reports.service';
import { BadRequestError } from '../../utils/errors';
import { logAudit } from '../../utils/logger';

/**
 * Lab reports over HTTP.
 *
 * Files come in as multipart and go out as links that expire, never as bytes
 * through this API: a report is a patient's medical record, and a link that
 * stops working is easier to live with than one that does not.
 */

/** The uploaded file, in the shape the service wants. */
function fileFrom(req: Request, field = 'file'): UploadedFile {
  const files = req.files as Record<string, Express.Multer.File[]> | undefined;
  const single = req.file;
  const picked = single ?? files?.[field]?.[0];
  if (!picked) throw new BadRequestError('No file was uploaded.');
  return { buffer: picked.buffer, mimetype: picked.mimetype, originalname: picked.originalname };
}

function optionalFile(req: Request, field: string): UploadedFile | undefined {
  const files = req.files as Record<string, Express.Multer.File[]> | undefined;
  const picked = files?.[field]?.[0];
  return picked ? { buffer: picked.buffer, mimetype: picked.mimetype, originalname: picked.originalname } : undefined;
}

/** Placement arrives as JSON inside a multipart field, or as a plain object. */
function placementFrom(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const text = value.trim();
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw new BadRequestError('The letterhead position could not be read.');
  }
}

const asBool = (value: unknown): boolean | undefined => {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'boolean') return value;
  return String(value).toLowerCase() === 'true';
};

export class LabReportsController {
  // ── Letterheads ───────────────────────────────────────────────────────────

  static async createLetterhead(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const letterhead = await LabReportsService.createLetterhead({
        name: req.body.name,
        file: fileFrom(req),
        placement: placementFrom(req.body.placement),
        isDefault: asBool(req.body.isDefault),
      });
      logAudit('LAB_LETTERHEAD_CREATE', req.user?.id ?? 'unknown', `Letterhead ${letterhead.id}`, req.ip);
      res.status(201).json({ status: 'success', data: { letterhead } });
    } catch (error) {
      next(error);
    }
  }

  static async listLetterheads(_req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      res.status(200).json({ status: 'success', data: { letterheads: await LabReportsService.listLetterheads() } });
    } catch (error) {
      next(error);
    }
  }

  static async updateLetterhead(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const letterhead = await LabReportsService.updateLetterhead(req.params.id, {
        name: req.body.name,
        placement: placementFrom(req.body.placement),
        isDefault: asBool(req.body.isDefault),
        isActive: asBool(req.body.isActive),
      });
      res.status(200).json({ status: 'success', data: { letterhead } });
    } catch (error) {
      next(error);
    }
  }

  static async deleteLetterhead(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      await LabReportsService.deleteLetterhead(req.params.id);
      res.status(200).json({ status: 'success', message: 'Letterhead removed' });
    } catch (error) {
      next(error);
    }
  }

  /**
   * The letterhead drawn on a page, as a PDF the screen can show.
   *
   * Nothing is stored: this is the admin moving the artwork around and looking
   * at where it lands.
   */
  static async previewLetterhead(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const pdf = await LabReportsService.previewLetterhead({
        letterheadId: req.body.letterheadId || req.query.letterheadId?.toString(),
        file: optionalFile(req, 'file'),
        report: optionalFile(req, 'report'),
        placement: placementFrom(req.body.placement),
      });
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', 'inline; filename="letterhead-preview.pdf"');
      res.status(200).send(pdf);
    } catch (error) {
      next(error);
    }
  }

  /** The size of a letterhead file, measured before it is saved. */
  static async measureLetterhead(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      res.status(200).json({ status: 'success', data: await LabReportsService.measure(fileFrom(req)) });
    } catch (error) {
      next(error);
    }
  }

  // ── Bookings and reports ─────────────────────────────────────────────────

  static async listBookings(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const bookings = await LabReportsService.listBookings({
        status: req.query.status?.toString(),
        search: req.query.search?.toString(),
        limit: req.query.limit ? Number(req.query.limit) : undefined,
      });
      res.status(200).json({ status: 'success', data: { bookings } });
    } catch (error) {
      next(error);
    }
  }

  static async bookingCounts(_req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const counts = await LabReportsService.newBookingCounts();
      res.status(200).json({ status: 'success', data: counts });
    } catch (error) {
      next(error);
    }
  }

  static async bookingReports(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const reports = await LabReportsService.reportsForBooking(req.params.bookingId);
      res.status(200).json({ status: 'success', data: { reports } });
    } catch (error) {
      next(error);
    }
  }

  static async addReport(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const report = await LabReportsService.addReport({
        bookingId: req.params.bookingId,
        file: fileFrom(req),
        title: req.body.title,
        notes: req.body.notes,
        // An empty string means "no letterhead"; absent means "use the default".
        letterheadId: req.body.letterheadId === '' ? null : req.body.letterheadId,
        placement: placementFrom(req.body.placement),
        userId: req.user?.id,
      });
      logAudit('LAB_REPORT_UPLOAD', req.user?.id ?? 'unknown', `Report ${report.id} on booking ${req.params.bookingId}`, req.ip);
      res.status(201).json({ status: 'success', data: { report } });
    } catch (error) {
      next(error);
    }
  }

  /** Several reports at once — one per test in the order. */
  static async addReports(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const uploaded = (req.files as Express.Multer.File[] | undefined) ?? [];
      const files: UploadedFile[] = uploaded.map((f) => ({
        buffer: f.buffer,
        mimetype: f.mimetype,
        originalname: f.originalname,
      }));

      // Titles arrive as repeated fields, so one file is a string and many are
      // an array. Both are normalised to a list in the files' own order.
      const raw = req.body.titles;
      const titles = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];

      const result = await LabReportsService.addReports({
        bookingId: req.params.bookingId,
        files,
        titles,
        notes: req.body.notes,
        letterheadId: req.body.letterheadId === '' ? null : req.body.letterheadId,
        placement: placementFrom(req.body.placement),
        userId: req.user?.id,
      });
      logAudit(
        'LAB_REPORT_UPLOAD_BULK',
        req.user?.id ?? 'unknown',
        `${result.reports.length} report(s) on booking ${req.params.bookingId}`,
        req.ip,
      );
      res.status(201).json({ status: 'success', data: result });
    } catch (error) {
      next(error);
    }
  }

  /** Sends every unsent report on a booking, with one notification. */
  static async releaseAll(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const reports = await LabReportsService.releaseAll(req.params.bookingId);
      logAudit('LAB_REPORT_RELEASE_ALL', req.user?.id ?? 'unknown', `Booking ${req.params.bookingId}`, req.ip);
      res.status(200).json({ status: 'success', data: { reports } });
    } catch (error) {
      next(error);
    }
  }

  /** Rebuilds the letterheaded copy, from the original upload every time. */
  static async recomposeReport(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const letterheadId = req.body.letterheadId === '' || req.body.letterheadId === null ? null : req.body.letterheadId;
      const report = await LabReportsService.compose(req.params.id, letterheadId, placementFrom(req.body.placement));
      res.status(200).json({ status: 'success', data: { report } });
    } catch (error) {
      next(error);
    }
  }

  static async releaseReport(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const report = await LabReportsService.releaseReport(req.params.id);
      logAudit('LAB_REPORT_RELEASE', req.user?.id ?? 'unknown', `Report ${report.id}`, req.ip);
      res.status(200).json({ status: 'success', data: { report } });
    } catch (error) {
      next(error);
    }
  }

  static async withdrawReport(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const report = await LabReportsService.withdrawReport(req.params.id);
      res.status(200).json({ status: 'success', data: { report } });
    } catch (error) {
      next(error);
    }
  }

  static async deleteReport(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      await LabReportsService.deleteReport(req.params.id);
      res.status(200).json({ status: 'success', message: 'Report removed' });
    } catch (error) {
      next(error);
    }
  }

  // ── What the patient sees ────────────────────────────────────────────────

  static async myReports(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const bookingId = req.query.bookingId?.toString();
      const reports = bookingId
        ? await LabReportsService.patientReportsForBooking(req.user!.id, bookingId)
        : await LabReportsService.patientReports(req.user!.id);
      res.status(200).json({ status: 'success', data: { reports } });
    } catch (error) {
      next(error);
    }
  }

  /** Redirects to a link that expires, so the file itself is never proxied. */
  static async openReport(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const url = await LabReportsService.fileUrlFor({
        reportId: req.params.id,
        userId: req.user!.id,
        isAdmin: req.user?.role === 'ADMIN',
      });
      res.redirect(url);
    } catch (error) {
      next(error);
    }
  }
}
