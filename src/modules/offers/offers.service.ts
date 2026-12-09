import { OfferScope } from '@prisma/client';
import prisma from '../../utils/prisma';
import { BadRequestError, NotFoundError } from '../../utils/errors';
import { plainMoney, round2 } from '../../utils/storefront';

const out = (o: any) => plainMoney(o, ['discountValue']);

const find = async (id: string) => {
  const offer = await prisma.offer.findUnique({ where: { id } });
  if (!offer) throw new NotFoundError('Offer not found.');
  return offer;
};

/** Admins pick calendar days; an offer runs from the first minute to the last, India time. */
function dates(data: any) {
  return {
    ...(data.validFrom && { validFrom: new Date(`${data.validFrom}T00:00:00.000+05:30`) }),
    ...(data.validUntil && { validUntil: new Date(`${data.validUntil}T23:59:59.999+05:30`) }),
  };
}

function assertSane(o: any) {
  if (Number(o.discountValue) <= 0) throw new BadRequestError('The discount must be greater than zero.');
  if (o.discountType === 'PERCENTAGE' && Number(o.discountValue) > 100) throw new BadRequestError('A percentage discount cannot exceed 100.');
  if (o.validUntil < o.validFrom) throw new BadRequestError('The end date must be on or after the start date.');
}

export class OffersService {
  static async listActive() {
    const now = new Date();
    const rows = await prisma.offer.findMany({
      where: { isActive: true, validFrom: { lte: now }, validUntil: { gte: now } },
      orderBy: [{ validUntil: 'asc' }, { createdAt: 'desc' }],
    });
    return rows.map(out);
  }

  static async listAll() {
    return (await prisma.offer.findMany({ orderBy: { createdAt: 'desc' } })).map(out);
  }

  static async create(data: any) {
    const row = { ...data, ...dates(data) };
    assertSane(row);
    return out(await prisma.offer.create({ data: row }));
  }

  static async update(id: string, data: any) {
    const row = { ...data, ...dates(data) };
    assertSane({ ...(await find(id)), ...row });
    return out(await prisma.offer.update({ where: { id }, data: row }));
  }

  static async remove(id: string) {
    await find(id);
    await prisma.offer.delete({ where: { id } });
  }

  /**
   * What a promo code takes off `amount`. Always worked out here, never taken
   * from the client. Throws when the code cannot be used.
   */
  static async price(code: string | null | undefined, scope: OfferScope, amount: number) {
    const promoCode = code?.trim().toUpperCase();
    if (!promoCode) return { promoCode: null, discount: 0, total: round2(amount) };
    const now = new Date();
    const offer = await prisma.offer.findUnique({ where: { promoCode } });
    if (!offer || !offer.isActive || offer.validFrom > now || offer.validUntil < now) {
      throw new BadRequestError('This promo code is invalid or has expired.');
    }
    if (offer.applicableOn !== 'ALL' && offer.applicableOn !== scope) {
      throw new BadRequestError('This promo code cannot be used for this service.');
    }
    const value = Number(offer.discountValue);
    const discount = round2(Math.min(amount, offer.discountType === 'PERCENTAGE' ? (amount * value) / 100 : value));
    return { promoCode, discount, total: round2(amount - discount) };
  }
}
