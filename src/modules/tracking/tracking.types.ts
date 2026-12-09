import { BookingStatus, StaffType } from '@prisma/client';

// Staff → Server Events 

export interface StaffLocationPayload {
  lat: number;
  lng: number;
  heading: number;    // 0–360 degrees from north
  speed: number;      // km/h
  accuracy: number;   // meters
  timestamp: number;  // Unix epoch ms from the device
  /**
   * The booking the provider is actively navigating to.
   *
   * Without it the server has to guess which of the provider's active bookings
   * to broadcast to — it picked the most recently updated one, so a provider
   * holding two jobs streamed their position to the wrong patient.
   */
  bookingId?: string;
  /**
   * Remaining travel time from the provider's turn-by-turn navigation, in
   * seconds. Present only while in-app navigation is running; when set it is
   * the ETA the provider sees, so the patient is shown the same number.
   */
  etaSeconds?: number;
  /** Remaining route distance from navigation, in meters. */
  remainingDistanceMeters?: number;
  /** True while the provider has turn-by-turn navigation running. */
  navActive?: boolean;
}

export interface StaffGoOnlinePayload {
  lat: number;
  lng: number;
}

export interface StaffAcceptDispatchPayload {
  bookingId: string;
}

export interface StaffBookingStatusPayload {
  bookingId: string;
  status: BookingStatus;
}

// Patient → Server Events 

export interface PatientTrackBookingPayload {
  bookingId: string;
}

// Server → Client Events 

export interface TrackingLocationEvent {
  lat: number;
  lng: number;
  heading: number;
  speed: number;
  etaMinutes: number | null;
  /** Straight-line distance from the provider to the patient, in km. */
  distanceKm: number | null;
  /** The booking this position belongs to, so a client can ignore stray rooms. */
  bookingId?: string;
  /** Navigation ETA in seconds when the provider is navigating, else null. */
  etaSeconds?: number | null;
  /** Where etaMinutes came from: the provider's navigation, or a server estimate. */
  etaSource?: 'navigation' | 'estimate';
  /** True while the provider has turn-by-turn navigation running. */
  navActive?: boolean;
  updatedAt: string;  // ISO 8601
}

export interface TrackingStatusChangedEvent {
  bookingId: string;
  status: BookingStatus;
  staffName: string;
  etaMinutes: number | null;
}

export interface TrackingStaffArrivedEvent {
  bookingId: string;
  staffName: string;
  arrivedAt: string;  // ISO 8601
}

export interface DispatchNewRequestEvent {
  bookingId: string;
  serviceType: string;
  amount: number;
  scheduledAt: string;
  distanceKm: number;
  etaMinutes: number;
  patientName: string;
  notes: string | null;
  expiresAt: string;  // ISO 8601 — when this offer expires
}

export interface DispatchAssignedEvent {
  bookingId: string;
  staffName: string;
  staffPhone: string;
  staffType: StaffType;
  distanceKm: number;
  etaMinutes: number;
}

export interface DispatchRequestExpiredEvent {
  bookingId: string;
  reason: string;
}

export interface AmbulanceDispatchEvent {
  bookingId: string;
  vehicleType: string;
  amount: number;
  pickupLat: number;
  pickupLng: number;
  pickupAddress: string | null;
  dropoffAddress: string | null;
  distanceKm: number;
  etaMinutes: number;
  patientName: string;
  emergencyNotes: string | null;
  expiresAt: string; // ISO 8601
}

// Socket Event Name Constants 

export const SOCKET_EVENTS = {
  // Staff → Server
  STAFF_GO_ONLINE: 'staff:go_online',
  STAFF_GO_OFFLINE: 'staff:go_offline',
  STAFF_LOCATION_UPDATE: 'staff:location_update',
  STAFF_ACCEPT_DISPATCH: 'staff:accept_dispatch',
  STAFF_BOOKING_STATUS: 'staff:booking_status_change',

  // Patient → Server
  PATIENT_TRACK_BOOKING: 'patient:track_booking',
  PATIENT_STOP_TRACKING: 'patient:stop_tracking',

  // Server → Client
  TRACKING_LOCATION: 'tracking:location',
  TRACKING_STATUS_CHANGED: 'tracking:status_changed',
  TRACKING_STAFF_ARRIVED: 'tracking:staff_arrived',

  // Dispatch
  DISPATCH_NEW_REQUEST: 'dispatch:new_request',
  DISPATCH_ASSIGNED: 'dispatch:assigned',
  DISPATCH_REQUEST_EXPIRED: 'dispatch:request_expired',

  // Ambulance Dispatch
  AMBULANCE_NEW_REQUEST: 'ambulance:new_request',
  AMBULANCE_ACCEPT: 'ambulance:accept',

  // Service radius governance
  RADIUS_UPDATED: 'radius:updated',

  // Errors
  ERROR: 'error_message',
} as const;

// Redis Key Helpers 

export const REDIS_KEYS = {
  STAFF_GEO: 'staff:locations',
  STAFF_META: (userId: string) => `staff:meta:${userId}`,
  STAFF_ONLINE: 'staff:online',
  DISPATCH_PENDING: (bookingId: string) => `dispatch:pending:${bookingId}`,
  DISPATCH_OFFER_QUEUE: (bookingId: string) => `dispatch:queue:${bookingId}`,
} as const;

// Internal Types 

export interface CachedStaffMeta {
  heading: string;
  speed: string;
  accuracy: string;
  lastUpdate: string;
  activeBookingId?: string;
}

export interface NearbyStaffResult {
  userId: string;
  distanceKm: number;
  lat: number;
  lng: number;
}
