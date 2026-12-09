import { EventEmitter } from 'events';
import { BookingStatus, AmbulanceStatus } from '@prisma/client';

/**
 * Typed event map for internal server-side events.
 * Ensures compile-time safety for event names and payloads.
 */
export interface DocnityEventMap {
  booking_paid: [booking: any];
  booking_status_changed: [bookingId: string, status: BookingStatus, staffUserId: string];
  ambulance_requested: [booking: any];
  ambulance_sos_notify: [data: { bookingId: string, patientName: string, patientPhone: string, emergencyContactName: string | null, emergencyContactPhone: string, pickupAddress: string }];
  ambulance_status_changed: [bookingId: string, status: AmbulanceStatus, staffUserId?: string];
}

/**
 * Type-safe wrapper around Node.js EventEmitter.
 * Usage: eventEmitter.emit('booking_paid', bookingObj)
 */
class TypedEventEmitter extends EventEmitter {
  override emit<K extends keyof DocnityEventMap>(event: K, ...args: DocnityEventMap[K]): boolean;
  override emit(event: string | symbol, ...args: any[]): boolean {
    return super.emit(event, ...args);
  }

  override on<K extends keyof DocnityEventMap>(event: K, listener: (...args: DocnityEventMap[K]) => void): this;
  override on(event: string | symbol, listener: (...args: any[]) => void): this {
    return super.on(event, listener);
  }
}

export const eventEmitter = new TypedEventEmitter();

export default eventEmitter;
