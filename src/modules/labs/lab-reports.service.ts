import { BookingStatus, LabReportStatus, Prisma, ServiceType } from '@prisma/client';

import prisma from '../../utils/prisma';
import logger from '../../utils/logger';
import { BadRequestError, ForbiddenError, NotFoundError } from '../../utils/errors';
import { UploadsService } from '../uploads/uploads.service';
import { NotificationsService } from '../notifications/notifications.service';
import {
  assertReadablePdf,
  composeReport,
  letterheadKind,
  measureArtwork,
  readPlacement,
  samplePdf,
  type LetterheadPlacement,
} from './lab-report.compose';

/**
 * Lab reports, and the letterheads that go on them.
 *
 * A lab booking is an ordinary ServiceBooking of type LAB_TEST — the same row
 * the patient made at checkout and the same one the admin sees in Bookings.
 * Reports hang off that booking rather than off a separate lab table, which is
 * what the old `LabTestBooking` model assumed: nothing has ever written to it,
 * so a report attached there would have belonged to a booking that does not
 * exist.
 *
 * Nothing reaches the patient until it is released. An admin can upload, look
 * at the composed file, move the letterhead and rebuild it as often as they
 * like first.
 */

const REPORT_FOLDER = 'lab-reports';
const LETTERHEAD_FOLDER = 'lab-letterheads';

export interface UploadedFile {
  buffer: Buffer;
  mimetype: string;
  originalname: string;
}

/** A file the app or admin screen can open, as a link that expires. */
async function fileUrl(key: string | null | undefined, seconds = 3600): Promise<string | null> {
  if (!key) return null;
  try {
    return await UploadsService.getPresignedUrl(key, seconds);
  } catch (err: any) {
    logger.error(`Could not sign lab file ${key}: ${err.message}`);
    return null;
  }
}

function assertPdf(file: UploadedFile): void {
  const isPdf = file.mimetype?.toLowerCase().includes('pdf') || file.originalname?.toLowerCase().endsWith('.pdf');
  if (!isPdf) {
    throw new BadRequestError('A lab report has to be a PDF.');
  }
}

export class LabReportsService {
  // ── Letterheads ───────────────────────────────────────────────────────────

  /**
   * Stores a letterhead and how it sits on the page.
   *
   * The first one saved becomes the default, so the common case — one clinic,
   * one letterhead — needs no further choosing.
   */
  static async createLetterhead(params: {
    name: string;
    file: UploadedFile;
    placement?: unknown;
    isDefault?: boolean;
  }) {
    const name = params.name?.trim();
    if (!name) throw new BadRequestError('Give the letterhead a name.');

    const kind = letterheadKind(params.file.mimetype, params.file.originalname);
    const placement = readPlacement(params.placement);

    // Read once here so a file that cannot be drawn is refused at upload,
    // rather than at the moment someone tries to send a patient a report. The
    // same read gives the artwork's size, which is what tells the admin whether
    // it is the right shape for a page.
    const artwork = await measureArtwork(params.file.buffer, kind);
    await composeReport({
      reportPdf: await samplePdf(),
      letterhead: params.file.buffer,
      letterheadKind: kind,
      placement,
    });

    const fileKey = await UploadsService.uploadFile(
      params.file.buffer,
      params.file.mimetype,
      params.file.originalname,
      LETTERHEAD_FOLDER,
    );

    const count = await prisma.labLetterhead.count();
    const isDefault = params.isDefault ?? count === 0;

    return prisma.$transaction(async (tx) => {
      if (isDefault) await tx.labLetterhead.updateMany({ data: { isDefault: false } });
      return tx.labLetterhead.create({
        data: {
          name,
          fileKey,
          fileType: kind,
          placement: placement as unknown as Prisma.InputJsonValue,
          artwork: artwork as unknown as Prisma.InputJsonValue,
          isDefault,
        },
      });
    });
  }

  static async listLetterheads() {
    const rows = await prisma.labLetterhead.findMany({
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }],
    });
    return Promise.all(
      rows.map(async (row) => ({
        ...row,
        placement: readPlacement(row.placement),
        // Measured at upload. Null on letterheads saved before sizes were
        // recorded, which the screen shows as "size unknown".
        artwork: row.artwork ?? null,
        fileUrl: await fileUrl(row.fileKey),
      })),
    );
  }

  /** Moving the artwork, renaming it, or making it the default. */
  static async updateLetterhead(
    id: string,
    data: { name?: string; placement?: unknown; isDefault?: boolean; isActive?: boolean },
  ) {
    const existing = await prisma.labLetterhead.findUnique({ where: { id } });
    if (!existing) throw new NotFoundError('Letterhead not found.');

    const update: Prisma.LabLetterheadUpdateInput = {};
    if (data.name !== undefined) {
      const name = data.name.trim();
      if (!name) throw new BadRequestError('Give the letterhead a name.');
      update.name = name;
    }
    if (data.placement !== undefined) {
      update.placement = readPlacement(data.placement) as unknown as Prisma.InputJsonValue;
    }
    if (data.isActive !== undefined) update.isActive = data.isActive;

    return prisma.$transaction(async (tx) => {
      if (data.isDefault === true) {
        await tx.labLetterhead.updateMany({ data: { isDefault: false } });
        update.isDefault = true;
      } else if (data.isDefault === false) {
        update.isDefault = false;
      }
      return tx.labLetterhead.update({ where: { id }, data: update });
    });
  }

  /**
   * Removes a letterhead.
   *
   * Reports already composed keep their file and the placement they were built
   * with, so deleting artwork never changes a report a patient has already been
   * given.
   */
  static async deleteLetterhead(id: string) {
    const existing = await prisma.labLetterhead.findUnique({ where: { id } });
    if (!existing) throw new NotFoundError('Letterhead not found.');
    await prisma.labLetterhead.delete({ where: { id } });
    return { id };
  }

  /**
   * The letterhead drawn onto a page, so an admin can see where it lands.
   *
   * Against a real report when one is given, otherwise against a sample page.
   * Returns PDF bytes for the screen to render — nothing is stored.
   */
  static async previewLetterhead(params: {
    letterheadId?: string;
    file?: UploadedFile;
    placement?: unknown;
    report?: UploadedFile;
  }): Promise<Buffer> {
    let bytes: Uint8Array;
    let kind: 'PDF' | 'IMAGE';
    let placement: LetterheadPlacement;

    if (params.file) {
      kind = letterheadKind(params.file.mimetype, params.file.originalname);
      bytes = params.file.buffer;
      placement = readPlacement(params.placement);
    } else if (params.letterheadId) {
      const row = await prisma.labLetterhead.findUnique({ where: { id: params.letterheadId } });
      if (!row) throw new NotFoundError('Letterhead not found.');
      bytes = await UploadsService.getFileBuffer(row.fileKey);
      kind = row.fileType === 'IMAGE' ? 'IMAGE' : 'PDF';
      // The placement being tried out wins over the saved one, so the preview
      // follows the admin's dragging before anything is saved.
      placement = readPlacement(params.placement ?? row.placement);
    } else {
      throw new BadRequestError('Give a letterhead to preview.');
    }

    const reportPdf = params.report ? params.report.buffer : await samplePdf();
    const composed = await composeReport({
      reportPdf,
      letterhead: bytes,
      letterheadKind: kind,
      placement,
    });
    return composed.bytes;
  }

  /**
   * What an uploaded file is, before it is saved.
   *
   * Lets the upload form say "this is 1654 × 300 and will print 38 mm tall"
   * while the admin is still choosing, rather than after the fact.
   */
  static async measure(file: UploadedFile) {
    const kind = letterheadKind(file.mimetype, file.originalname);
    return { fileType: kind, artwork: await measureArtwork(file.buffer, kind) };
  }

  // ── Bookings ──────────────────────────────────────────────────────────────

  /**
   * Lab bookings for the admin screen, newest first.
   *
   * These are ServiceBookings of type LAB_TEST: what the patient actually
   * booked. Each carries its reports so the list can show which are still
   * waiting for one.
   */
  static async listBookings(filters: { status?: string; search?: string; limit?: number } = {}) {
    const where: Prisma.ServiceBookingWhereInput = { serviceType: ServiceType.LAB_TEST };
    if (filters.status && filters.status in BookingStatus) {
      where.status = filters.status as BookingStatus;
    }
    if (filters.search?.trim()) {
      const search = filters.search.trim();
      where.OR = [
        { id: { contains: search, mode: 'insensitive' } },
        { notes: { contains: search, mode: 'insensitive' } },
        { patient: { user: { name: { contains: search, mode: 'insensitive' } } } },
        { patient: { user: { phone: { contains: search } } } },
      ];
    }

    const bookings = await prisma.serviceBooking.findMany({
      where,
      include: {
        patient: { include: { user: { select: { id: true, name: true, phone: true, email: true } } } },
        staff: { include: { user: { select: { id: true, name: true, phone: true } } } },
        labReports: { orderBy: { createdAt: 'desc' }, include: { letterhead: { select: { id: true, name: true } } } },
        // The codes a collector reads back, so support can answer for them.
        attendanceSessions: {
          orderBy: { dayNumber: 'asc' },
          select: { id: true, dayNumber: true, date: true, otp: true, isCompleted: true, verifiedAt: true },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: Math.min(500, Math.max(1, filters.limit ?? 200)),
    });

    return Promise.all(bookings.map((booking) => this.presentBooking(booking)));
  }

  /** Lab bookings made in the last `windowHours`, for the sidebar's "new" badge. */
  static async newBookingCounts(windowHours = 24) {
    const since = new Date(Date.now() - windowHours * 60 * 60 * 1000);
    const last24h = await prisma.serviceBooking.count({
      where: { serviceType: ServiceType.LAB_TEST, createdAt: { gte: since } },
    });
    return { last24h, windowHours };
  }

  private static async presentBooking(booking: any) {
    const notes = parseNotes(booking.notes);
    return {
      id: booking.id,
      bookingNumber: booking.bookingNumber,
      status: booking.status,
      scheduledAt: booking.scheduledAt,
      createdAt: booking.createdAt,
      amount: Number(booking.amount),
      isPaid: booking.isPaid,
      paymentMethod: booking.paymentMethod,
      paymentStatus: booking.paymentStatus ?? null,
      walletAmount: booking.walletAmount != null ? Number(booking.walletAmount) : 0,
      tests: notes.serviceName ?? notes.productSummaries?.join(', ') ?? 'Lab test',
      testList: Array.isArray(notes.productSummaries) ? notes.productSummaries : [],
      address: notes.address ?? null,
      // Where the sample is collected from. Kept as coordinates as well as
      // text so the screen can open it on a map rather than asking an admin to
      // retype an address into one.
      location:
        booking.startLocationLat != null && booking.startLocationLng != null
          ? { lat: booking.startLocationLat, lng: booking.startLocationLng }
          : null,
      concern: notes.concern ?? notes.mainConcern ?? null,
      patient: {
        id: booking.patient?.id ?? null,
        userId: booking.patient?.userId ?? null,
        name: notes.patientName ?? booking.patient?.user?.name ?? null,
        phone: notes.patientPhone ?? booking.patient?.user?.phone ?? null,
        email: booking.patient?.user?.email ?? null,
        age: notes.patientAge ?? null,
        gender: notes.patientGender ?? null,
      },
      collector: booking.staff?.user?.name ?? null,
      collectorPhone: booking.staff?.user?.phone ?? null,
      staffId: booking.staffId ?? null,
      // Raw notes JSON — the frontend needs this to read the `patients` array
      // that the Flutter app writes at checkout for multi-patient packages.
      notes: booking.notes ?? null,
      // Convenience: all patients (primary + additional) parsed from notes.
      // Patient index 0 is the primary patient already shown in the patient card.
      extraPatients: Array.isArray(notes.patients) && notes.patients.length > 1
        ? notes.patients.slice(1)
        : [],
      // What the collector and patient verify the visit with.
      completionOtp: booking.completionOtp ?? null,
      sessions: (booking.attendanceSessions ?? []).map((session: any) => ({
        id: session.id,
        dayNumber: session.dayNumber,
        date: session.date,
        otp: session.otp,
        isCompleted: session.isCompleted,
        verifiedAt: session.verifiedAt,
      })),
      reports: await Promise.all((booking.labReports ?? []).map((report: any) => this.presentReport(report))),
    };
  }

  private static async presentReport(report: any) {
    return {
      id: report.id,
      bookingId: report.bookingId,
      title: report.title,
      status: report.status,
      releasedAt: report.releasedAt,
      notes: report.notes,
      letterhead: report.letterhead ?? null,
      letterheadId: report.letterheadId,
      placement: report.placement ? readPlacement(report.placement) : null,
      createdAt: report.createdAt,
      updatedAt: report.updatedAt,
      // The composed file when there is one, otherwise the upload itself.
      fileUrl: await fileUrl(report.fileKey ?? report.sourceKey),
      sourceUrl: await fileUrl(report.sourceKey),
    };
  }

  // ── Reports ───────────────────────────────────────────────────────────────

  /**
   * Attaches a report to a lab booking, with the letterhead on it.
   *
   * The upload is kept as it arrived and the letterheaded copy is stored beside
   * it, so the letterhead can be moved or changed later without going back to
   * the lab for the original.
   */
  static async addReport(params: {
    bookingId: string;
    file: UploadedFile;
    title?: string;
    notes?: string;
    letterheadId?: string | null;
    placement?: unknown;
    userId?: string;
  }) {
    assertPdf(params.file);
    // Read it before anything is stored: a file that cannot be opened must not
    // become a report row and an S3 object that a patient could be sent.
    await assertReadablePdf(params.file.buffer);

    const booking = await prisma.serviceBooking.findUnique({
      where: { id: params.bookingId },
      select: { id: true, serviceType: true },
    });
    if (!booking) throw new NotFoundError('Booking not found.');
    if (booking.serviceType !== ServiceType.LAB_TEST) {
      throw new BadRequestError('That booking is not a lab test.');
    }

    const sourceKey = await UploadsService.uploadFile(
      params.file.buffer,
      params.file.mimetype,
      params.file.originalname,
      REPORT_FOLDER,
    );

    const report = await prisma.labReport.create({
      data: {
        bookingId: params.bookingId,
        title: params.title?.trim() || params.file.originalname || 'Lab report',
        sourceKey,
        notes: params.notes?.trim() || null,
        createdByUserId: params.userId ?? null,
      },
    });

    // Compose against whichever letterhead applies. Chosen explicitly, or the
    // default; `letterheadId: null` means the admin asked for none.
    const letterhead =
      params.letterheadId === null
        ? null
        : params.letterheadId
          ? await prisma.labLetterhead.findUnique({ where: { id: params.letterheadId } })
          : await prisma.labLetterhead.findFirst({ where: { isDefault: true, isActive: true } });

    if (!letterhead) {
      return this.getReport(report.id);
    }

    return this.compose(report.id, letterhead.id, params.placement ?? letterhead.placement, params.file.buffer);
  }

  /**
   * Attaches several reports to one booking.
   *
   * A lab booking is usually a basket — seven packages in one order is normal —
   * and each comes back as its own PDF. Uploading them one at a time means
   * seven trips through the same form, so they are taken together and each is
   * letterheaded as it lands. A file that cannot be read stops only itself:
   * the rest are still attached, and the failures are named.
   */
  static async addReports(params: {
    bookingId: string;
    files: UploadedFile[];
    /// One per file, in the same order. A blank falls back to the file name.
    titles?: (string | undefined)[];
    notes?: string;
    letterheadId?: string | null;
    placement?: unknown;
    userId?: string;
  }) {
    if (params.files.length === 0) throw new BadRequestError('No files were uploaded.');

    const saved: any[] = [];
    const failed: { file: string; reason: string }[] = [];

    for (let i = 0; i < params.files.length; i++) {
      const file = params.files[i];
      try {
        saved.push(
          await this.addReport({
            bookingId: params.bookingId,
            file,
            title: params.titles?.[i],
            notes: params.notes,
            letterheadId: params.letterheadId,
            placement: params.placement,
            userId: params.userId,
          }),
        );
      } catch (err: any) {
        failed.push({ file: file.originalname, reason: err?.message ?? 'Could not be attached.' });
      }
    }

    return { reports: saved, failed };
  }

  /**
   * Sends every unsent report on a booking to the patient at once.
   *
   * With one report per test, releasing them one by one is seven presses and
   * seven notifications. The patient is told once, about all of them.
   */
  static async releaseAll(bookingId: string) {
    const drafts = await prisma.labReport.findMany({
      where: { bookingId, status: LabReportStatus.DRAFT },
      select: { id: true },
    });
    for (const draft of drafts) {
      await this.releaseReport(draft.id, { notify: false });
    }

    if (drafts.length > 0) {
      const booking = await prisma.serviceBooking.findUnique({
        where: { id: bookingId },
        include: { patient: { select: { userId: true } } },
      });
      const userId = booking?.patient?.userId;
      if (userId) {
        NotificationsService.sendNotificationToUser(
          userId,
          drafts.length === 1 ? 'Your lab report is ready' : 'Your lab reports are ready',
          drafts.length === 1
            ? 'It is now available in your bookings.'
            : `${drafts.length} reports are now available in your bookings.`,
          { type: 'LAB_REPORT', bookingId },
        ).catch((err: any) => logger.error(`Could not notify ${userId}: ${err.message}`));
      }
    }

    return this.reportsForBooking(bookingId);
  }

  /**
   * Builds (or rebuilds) the letterheaded copy of a report.
   *
   * Always works from the original upload, so composing twice cannot stack two
   * letterheads on top of each other.
   */
  static async compose(
    reportId: string,
    letterheadId: string | null,
    placement?: unknown,
    sourceBuffer?: Buffer,
  ) {
    const report = await prisma.labReport.findUnique({ where: { id: reportId } });
    if (!report) throw new NotFoundError('Report not found.');

    if (!letterheadId) {
      await prisma.labReport.update({
        where: { id: reportId },
        data: { fileKey: null, letterheadId: null, placement: Prisma.DbNull },
      });
      return this.getReport(reportId);
    }

    const letterhead = await prisma.labLetterhead.findUnique({ where: { id: letterheadId } });
    if (!letterhead) throw new NotFoundError('Letterhead not found.');

    const used = readPlacement(placement ?? letterhead.placement);
    const source = sourceBuffer ?? (await UploadsService.getFileBuffer(report.sourceKey));
    const artwork = await UploadsService.getFileBuffer(letterhead.fileKey);

    const composed = await composeReport({
      reportPdf: source,
      letterhead: artwork,
      letterheadKind: letterhead.fileType === 'IMAGE' ? 'IMAGE' : 'PDF',
      placement: used,
    });

    const fileKey = await UploadsService.uploadFile(
      composed.bytes,
      'application/pdf',
      `${report.title.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}-letterhead.pdf`,
      REPORT_FOLDER,
    );

    await prisma.labReport.update({
      where: { id: reportId },
      data: {
        fileKey,
        letterheadId,
        placement: used as unknown as Prisma.InputJsonValue,
      },
    });

    return this.getReport(reportId);
  }

  /** Every report on one booking, draft ones included: this is the admin view. */
  static async reportsForBooking(bookingId: string) {
    const reports = await prisma.labReport.findMany({
      where: { bookingId },
      include: { letterhead: { select: { id: true, name: true } } },
      orderBy: { createdAt: 'desc' },
    });
    return Promise.all(reports.map((report) => this.presentReport(report)));
  }

  static async getReport(id: string) {
    const report = await prisma.labReport.findUnique({
      where: { id },
      include: { letterhead: { select: { id: true, name: true } } },
    });
    if (!report) throw new NotFoundError('Report not found.');
    return this.presentReport(report);
  }

  /**
   * Lets the patient see it. Until this, a report exists only for the admin.
   *
   * The patient is told: a report nobody knows about is a report nobody reads,
   * and the app cannot poll for something it was never told to expect.
   */
  static async releaseReport(id: string, options: { notify?: boolean } = {}) {
    const report = await prisma.labReport.findUnique({
      where: { id },
      include: { booking: { include: { patient: { select: { userId: true } } } } },
    });
    if (!report) throw new NotFoundError('Report not found.');

    const first = !report.releasedAt;
    await prisma.labReport.update({
      where: { id },
      data: { status: LabReportStatus.RELEASED, releasedAt: report.releasedAt ?? new Date() },
    });

    // Best-effort: a notification that cannot be delivered must not undo the
    // release, or the admin is left pressing a button that never takes.
    const userId = report.booking?.patient?.userId;
    if (first && userId && options.notify !== false) {
      NotificationsService.sendNotificationToUser(
        userId,
        'Your lab report is ready',
        `${report.title} is now available in your bookings.`,
        { type: 'LAB_REPORT', reportId: report.id, bookingId: report.bookingId },
      ).catch((err: any) => logger.error(`Could not notify ${userId} about report ${report.id}: ${err.message}`));
    }

    return this.getReport(id);
  }

  /** Takes it back out of the patient's hands — a wrong file, a wrong patient. */
  static async withdrawReport(id: string) {
    const report = await prisma.labReport.findUnique({ where: { id } });
    if (!report) throw new NotFoundError('Report not found.');
    await prisma.labReport.update({ where: { id }, data: { status: LabReportStatus.DRAFT } });
    return this.getReport(id);
  }

  static async deleteReport(id: string) {
    const report = await prisma.labReport.findUnique({ where: { id } });
    if (!report) throw new NotFoundError('Report not found.');
    await prisma.labReport.delete({ where: { id } });
    return { id };
  }

  // ── What the patient sees ────────────────────────────────────────────────

  /** Every released report belonging to this patient, newest first. */
  static async patientReports(userId: string) {
    const patient = await prisma.patientProfile.findUnique({ where: { userId }, select: { id: true } });
    if (!patient) return [];

    const reports = await prisma.labReport.findMany({
      where: { status: LabReportStatus.RELEASED, booking: { patientId: patient.id } },
      include: {
        letterhead: { select: { id: true, name: true } },
        booking: { select: { id: true, scheduledAt: true, notes: true } },
      },
      orderBy: { releasedAt: 'desc' },
    });

    return Promise.all(
      reports.map(async (report) => ({
        ...(await this.presentReport(report)),
        // The patient has no use for the un-letterheaded original.
        sourceUrl: undefined,
        bookedFor: report.booking?.scheduledAt ?? null,
        tests: parseNotes(report.booking?.notes).serviceName ?? 'Lab test',
      })),
    );
  }

  /** Reports on one booking, as the patient may see them. */
  static async patientReportsForBooking(userId: string, bookingId: string) {
    const all = await this.patientReports(userId);
    return all.filter((report) => report.bookingId === bookingId);
  }

  /**
   * A link to the file, checked against who is asking.
   *
   * A patient may open their own released reports and nothing else; an admin
   * may open any, released or not.
   */
  static async fileUrlFor(params: { reportId: string; userId: string; isAdmin: boolean }) {
    const report = await prisma.labReport.findUnique({
      where: { id: params.reportId },
      include: { booking: { include: { patient: { select: { userId: true } } } } },
    });
    if (!report) throw new NotFoundError('Report not found.');

    if (!params.isAdmin) {
      const owner = report.booking?.patient?.userId;
      if (owner !== params.userId) throw new ForbiddenError('That report belongs to another patient.');
      if (report.status !== LabReportStatus.RELEASED) {
        throw new ForbiddenError('That report has not been released yet.');
      }
    }

    const url = await fileUrl(report.fileKey ?? report.sourceKey);
    if (!url) throw new NotFoundError('That report file is missing.');
    return url;
  }
}

/** The booking's notes blob, which is where the app stores the patient details. */
function parseNotes(notes: string | null | undefined): Record<string, any> {
  if (!notes) return {};
  try {
    const parsed = JSON.parse(notes);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}
