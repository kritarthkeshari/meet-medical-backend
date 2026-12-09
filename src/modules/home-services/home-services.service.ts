import { HomeServiceRequestStatus } from '@prisma/client';
import prisma from '../../utils/prisma';
import { BadRequestError, ConflictError, NotFoundError } from '../../utils/errors';
import { assertBookableSlot, pageOf, plainMoney } from '../../utils/storefront';
import { OffersService } from '../offers/offers.service';

const service = (s: any) => plainMoney(s, ['startingPrice']);
const request = (r: any) => plainMoney(r, ['startingPrice', 'discount']);

const NEXT: Record<HomeServiceRequestStatus, HomeServiceRequestStatus[]> = {
  PENDING: ['CONFIRMED', 'ASSIGNED', 'CANCELLED'],
  CONFIRMED: ['ASSIGNED', 'CANCELLED'],
  ASSIGNED: ['COMPLETED', 'CANCELLED'],
  COMPLETED: [],
  CANCELLED: [],
};

const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

const findService = async (id: string) => {
  const row = await prisma.homeService.findUnique({ where: { id } });
  if (!row) throw new NotFoundError('Home service not found.');
  return row;
};

export class HomeServicesService {
  static async listActive() {
    const rows = await prisma.homeService.findMany({ where: { isActive: true }, orderBy: [{ displayOrder: 'asc' }, { name: 'asc' }] });
    return rows.map(service);
  }

  static async listAll() {
    return (await prisma.homeService.findMany({ orderBy: [{ displayOrder: 'asc' }, { name: 'asc' }] })).map(service);
  }

  private static async slugFor(wanted: string, ownId?: string) {
    const slug = slugify(wanted);
    if (!slug) throw new BadRequestError('Enter a name or slug with letters or numbers.');
    const taken = await prisma.homeService.findUnique({ where: { slug } });
    if (taken && taken.id !== ownId) throw new ConflictError('Another home service already uses this slug.');
    return slug;
  }

  static async create(data: any) {
    const slug = await this.slugFor(data.slug || data.name);
    return service(await prisma.homeService.create({ data: { ...data, slug } }));
  }

  static async update(id: string, data: any) {
    await findService(id);
    const { slug, ...rest } = data;
    return service(await prisma.homeService.update({
      where: { id }, data: { ...rest, ...(slug && { slug: await this.slugFor(slug, id) }) },
    }));
  }

  static async remove(id: string) {
    await findService(id);
    await prisma.homeService.delete({ where: { id } });
  }

  // ── Requests ──────────────────────────────────────────────────────────────
  static async book(userId: string, data: any) {
    const { serviceId, promoCode, scheduledDate, ...rest } = data;
    const s = await prisma.homeService.findFirst({ where: { id: serviceId, isActive: true } });
    if (!s) throw new NotFoundError('This home service is no longer available.');
    assertBookableSlot(scheduledDate, rest.timeSlot);
    const priced = await OffersService.price(promoCode, 'HOME_SERVICES', Number(s.startingPrice));
    return request(await prisma.homeServiceRequest.create({
      data: {
        ...rest, userId, serviceId: s.id, serviceName: s.name, scheduledDate: new Date(scheduledDate),
        startingPrice: s.startingPrice, pricingUnit: s.pricingUnit, discount: priced.discount, promoCode: priced.promoCode,
      },
    }));
  }

  static async mine(userId: string) {
    return (await prisma.homeServiceRequest.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: 100 })).map(request);
  }

  static async cancelMine(userId: string, id: string) {
    const r = await prisma.homeServiceRequest.updateMany({
      where: { id, userId, status: { in: ['PENDING', 'CONFIRMED'] } }, data: { status: 'CANCELLED' },
    });
    if (r.count !== 1) throw new BadRequestError('This request can no longer be cancelled online. Please contact support.');
  }

  static async listRequests(query: any) {
    const where = { ...(query.status && { status: query.status }), ...(query.date && { scheduledDate: new Date(query.date) }) };
    const { page, limit, skip, take } = pageOf(query);
    const [rows, total] = await Promise.all([
      prisma.homeServiceRequest.findMany({ where, orderBy: { createdAt: 'desc' }, skip, take }),
      prisma.homeServiceRequest.count({ where }),
    ]);
    return { items: rows.map(request), total, page, limit };
  }

  static async updateRequest(id: string, data: { status?: HomeServiceRequestStatus; assignedTo?: string | null }) {
    const r = await prisma.homeServiceRequest.findUnique({ where: { id } });
    if (!r) throw new NotFoundError('Request not found.');
    const status = data.status ?? r.status;
    if (status !== r.status && !NEXT[r.status].includes(status)) {
      throw new BadRequestError(`A ${r.status.toLowerCase()} request cannot be moved to ${status.toLowerCase()}.`);
    }
    const changed = await prisma.homeServiceRequest.updateMany({ where: { id, status: r.status }, data });
    if (changed.count !== 1) throw new ConflictError('This request was just changed by someone else. Please refresh.');
    return request(await prisma.homeServiceRequest.findUnique({ where: { id } }));
  }
}
