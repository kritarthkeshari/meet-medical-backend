import { BadRequestError } from '../../../utils/errors';

export function assertDoctorBookingAcceptable(status: string, scheduledAt: Date | string | null, now = new Date()): void {
  if (status !== 'PENDING') throw new BadRequestError('Only pending bookings can be accepted.');
  if (scheduledAt != null && new Date(scheduledAt).getTime() <= now.getTime()) {
    throw new BadRequestError('This booking has expired and can no longer be accepted.');
  }
}
