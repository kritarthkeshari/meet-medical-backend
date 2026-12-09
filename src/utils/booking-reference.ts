import prisma from './prisma';

/** What a person sees for a booking made since serial numbers began. */
export const formatBookingNumber = (bookingNumber: number) => String(bookingNumber);

/** The serial number in what someone typed: "1001" or "#1001". */
export function bookingNumberFrom(text: string): number | null {
  const match = /^#?(\d{4,9})$/.exec(text.trim());
  return match ? Number(match[1]) : null;
}

/** The reference to show: the serial number, or the old short id for older bookings. */
export function bookingReference(booking: { id: string; bookingNumber?: number | null }): string {
  return booking.bookingNumber != null
    ? formatBookingNumber(booking.bookingNumber)
    : booking.id.slice(0, 8).toUpperCase();
}

/** The same, when only the id is to hand. Never throws: a reference is not worth failing over. */
export async function bookingReferenceById(id: string): Promise<string> {
  try {
    const where = { where: { id }, select: { bookingNumber: true } };
    const found =
      (await prisma.serviceBooking.findUnique(where)) ??
      (await prisma.doctorBooking.findUnique(where)) ??
      (await prisma.nursingRequest.findUnique(where)) ??
      (await prisma.labTestBooking.findUnique(where)) ??
      (await prisma.pharmacyOrder.findUnique(where));
    return bookingReference({ id, bookingNumber: found?.bookingNumber });
  } catch {
    return bookingReference({ id });
  }
}

/** References for many bookings at once, keyed by id, for lists. */
export async function bookingReferencesFor(ids: (string | null | undefined)[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids.filter((id): id is string => !!id))];
  const numbers = new Map<string, number | null>();
  if (unique.length > 0) {
    const args = { where: { id: { in: unique } }, select: { id: true, bookingNumber: true } };
    const rows = await Promise.all([
      prisma.pharmacyOrder.findMany(args),
      prisma.labTestBooking.findMany(args),
      prisma.nursingRequest.findMany(args),
      prisma.doctorBooking.findMany(args),
      prisma.serviceBooking.findMany(args),
    ]);
    for (const row of rows.flat()) numbers.set(row.id, row.bookingNumber);
  }
  return new Map(unique.map((id) => [id, bookingReference({ id, bookingNumber: numbers.get(id) })]));
}

/**
 * What to store when someone types a booking reference by hand. A serial number
 * becomes the booking's internal id, so links keep working; anything else, such
 * as an internal id, is kept as typed.
 */
export async function bookingIdFromTyped(text: string): Promise<string> {
  const bookingNumber = bookingNumberFrom(text);
  if (bookingNumber == null) return text;
  const where = { where: { bookingNumber }, select: { id: true } };
  const found =
    (await prisma.serviceBooking.findUnique(where)) ??
    (await prisma.doctorBooking.findUnique(where)) ??
    (await prisma.nursingRequest.findUnique(where)) ??
    (await prisma.labTestBooking.findUnique(where)) ??
    (await prisma.pharmacyOrder.findUnique(where));
  return found?.id ?? text;
}
