import { LabOrderStatus, Prisma } from '@prisma/client';
import prisma from '../../utils/prisma';
import { BadRequestError, ConflictError, NotFoundError } from '../../utils/errors';
import { assertBookableSlot, pageOf, plainMoney, round2 } from '../../utils/storefront';
import { OffersService } from '../offers/offers.service';
import { UploadsService } from '../uploads/uploads.service';

const FLOW: LabOrderStatus[] = ['PENDING', 'PHLEBOTOMIST_ASSIGNED', 'SAMPLE_COLLECTED', 'PROCESSING', 'REPORT_READY', 'COMPLETED'];

// Never selects the report's bytes or storage key: those only leave through openReport().
const include = {
  items: true,
  report: { select: { fileName: true, createdAt: true } },
} satisfies Prisma.LabOrderInclude;

const out = (o: any) => ({
  ...plainMoney(o, ['subtotal', 'discount', 'total']),
  items: o.items.map((i: any) => plainMoney(i, ['price'])),
});

const find = async (id: string) => {
  const order = await prisma.labOrder.findUnique({ where: { id }, include });
  if (!order) throw new NotFoundError('Booking not found.');
  return order;
};

const s3Ready = () => !!(process.env.AWS_S3_BUCKET && process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY);

export class LabOrdersService {
  static async book(userId: string, data: any) {
    const { testIds, promoCode, scheduledDate, ...rest } = data;
    const ids = [...new Set<string>(testIds)];
    const tests = await prisma.labTest.findMany({ where: { id: { in: ids }, isActive: true } });
    if (tests.length !== ids.length) throw new BadRequestError('A test in your cart is no longer available. Please review your cart.');
    assertBookableSlot(scheduledDate, rest.timeSlot);
    const noHome = rest.collectionMode === 'HOME' && tests.find((t) => !t.isAtHome);
    if (noHome) throw new BadRequestError(`${noHome.name} needs a lab visit and cannot be collected at home.`);

    const subtotal = round2(tests.reduce((sum, t) => sum + t.price, 0));
    const priced = await OffersService.price(promoCode, 'BLOOD_TESTS', subtotal);
    return out(await prisma.labOrder.create({
      data: {
        ...rest,
        address: rest.collectionMode === 'HOME' ? rest.address : null,
        userId, scheduledDate: new Date(scheduledDate), subtotal,
        discount: priced.discount, total: priced.total, promoCode: priced.promoCode,
        items: { create: tests.map((t) => ({ testId: t.id, testName: t.name, price: t.price })) },
      },
      include,
    }));
  }

  static async mine(userId: string) {
    return (await prisma.labOrder.findMany({ where: { userId }, include, orderBy: { createdAt: 'desc' }, take: 100 })).map(out);
  }

  static async cancelMine(userId: string, id: string) {
    const r = await prisma.labOrder.updateMany({
      where: { id, userId, status: { in: ['PENDING', 'PHLEBOTOMIST_ASSIGNED'] } }, data: { status: 'CANCELLED' },
    });
    if (r.count !== 1) throw new BadRequestError('This booking can no longer be cancelled online. Please contact support.');
  }

  static async list(query: any) {
    const where = { ...(query.status && { status: query.status }), ...(query.date && { scheduledDate: new Date(query.date) }) };
    const { page, limit, skip, take } = pageOf(query);
    const [rows, total] = await Promise.all([
      prisma.labOrder.findMany({ where, include, orderBy: { createdAt: 'desc' }, skip, take }),
      prisma.labOrder.count({ where }),
    ]);
    return { items: rows.map(out), total, page, limit };
  }

  static async update(id: string, data: { status?: LabOrderStatus; phlebotomist?: string | null; isPaid?: boolean }) {
    const order = await find(id);
    const status = data.status ?? order.status;
    if (status !== order.status) {
      const closed = order.status === 'CANCELLED' || order.status === 'COMPLETED';
      const forward = status === 'CANCELLED' || FLOW.indexOf(status) > FLOW.indexOf(order.status);
      if (closed || !forward) throw new BadRequestError('A booking only moves forward through its stages.');
      if ((status === 'REPORT_READY' || status === 'COMPLETED') && !order.report) {
        throw new BadRequestError('Upload the report first.');
      }
      if (status === 'PHLEBOTOMIST_ASSIGNED' && !(data.phlebotomist ?? order.phlebotomist)) {
        throw new BadRequestError("Enter the phlebotomist's name first.");
      }
    }
    const changed = await prisma.labOrder.updateMany({ where: { id, status: order.status }, data });
    if (changed.count !== 1) throw new ConflictError('This booking was just changed by someone else. Please refresh.');
    return out(await find(id));
  }

  /** Attaches (or replaces) the report, and marks the booking Report Ready. */
  static async attachReport(id: string, input: { file?: Express.Multer.File; url?: string }) {
    const order = await find(id);
    if (order.status === 'CANCELLED') throw new BadRequestError('This booking was cancelled.');

    const report: { fileName: string; url: string | null; fileKey: string | null; content: Buffer | null } = {
      fileName: `report-${order.orderNumber}.pdf`, url: null, fileKey: null, content: null,
    };
    if (input.file) {
      if (input.file.buffer.subarray(0, 5).toString('latin1') !== '%PDF-') throw new BadRequestError('A lab report has to be a PDF.');
      if (s3Ready()) {
        report.fileKey = await UploadsService.uploadFile(input.file.buffer, 'application/pdf', 'report.pdf', 'lab-reports');
      } else {
        report.content = input.file.buffer;
      }
    } else if (input.url) {
      report.url = input.url;
    } else {
      throw new BadRequestError('Choose a PDF or enter a report link.');
    }

    const old = await prisma.labOrderReport.findUnique({ where: { orderId: id }, select: { fileKey: true } });
    await prisma.$transaction(async (tx) => {
      const changed = await tx.labOrder.updateMany({
        where: { id, status: order.status },
        data: { status: order.status === 'COMPLETED' ? 'COMPLETED' : 'REPORT_READY' },
      });
      if (changed.count !== 1) throw new ConflictError('This booking was just changed by someone else. Please refresh.');
      await tx.labOrderReport.upsert({
        where: { orderId: id }, create: { ...report, orderId: id }, update: { ...report, createdAt: new Date() },
      });
    });
    if (old?.fileKey) await UploadsService.deleteFiles([old.fileKey]);
    return out(await find(id));
  }

  /** The report itself. `userId` limits it to that patient's own. */
  static async openReport(id: string, userId?: string): Promise<{ url?: string; content?: Buffer; fileName: string }> {
    const report = await prisma.labOrderReport.findFirst({
      where: { orderId: id, ...(userId && { order: { userId, status: { in: ['REPORT_READY', 'COMPLETED'] as LabOrderStatus[] } } }) },
    });
    if (!report) throw new NotFoundError('Report not found.');
    if (report.url) return { url: report.url, fileName: report.fileName };
    const content = report.content ?? (await UploadsService.getFileBuffer(report.fileKey!));
    return { content: Buffer.from(content), fileName: report.fileName };
  }
}
