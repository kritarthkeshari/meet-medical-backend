import { ServiceType, AmbulanceVehicleType } from '@prisma/client';

// Define standard pricing tariffs (in main currency units, e.g. INR)
export const TARIFFS: Record<ServiceType, number> = {
  [ServiceType.NURSE_VISIT]: 600.00,
  [ServiceType.PHYSIOTHERAPY]: 800.00,
  [ServiceType.CARETAKER]: 1500.00,
  [ServiceType.INJECTION]: 250.00,
  [ServiceType.MEDICAL_EQUIPMENT]: 0.00,
  [ServiceType.MEDICINE_ORDER]: 0.00,
  [ServiceType.LAB_TEST]: 500.00,
  [ServiceType.DOCTOR_VISIT]: 800.00,
  [ServiceType.AMBULANCE]: 500.00,
};

// Ambulance pricing per vehicle type
export const AMBULANCE_PRICING: Record<AmbulanceVehicleType, { baseFare: number; perKmRate: number }> = {
  [AmbulanceVehicleType.BASIC]: { baseFare: 500, perKmRate: 25 },
  [AmbulanceVehicleType.ADVANCED_LIFE_SUPPORT]: { baseFare: 1500, perKmRate: 40 },
  [AmbulanceVehicleType.ICU_ON_WHEELS]: { baseFare: 3000, perKmRate: 60 },
};

/**
 * Calculates the distance between two GPS coordinates using the Haversine formula.
 */
export function calculateHaversineDistance(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): number {
  const R = 6371; // Earth's radius in km
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c; // Distance in km
}

/**
 * Calculates the verified booking amount server-side.
 * @param serviceType The service being booked.
 * @returns The final calculated cost.
 */
export function calculateBookingAmount(serviceType: ServiceType): number {
  const baseRate = TARIFFS[serviceType];
  if (baseRate === undefined || baseRate === null) {
    throw new Error(`Invalid or unsupported service type: ${serviceType}`);
  }
  return baseRate;
}

/**
 * Calculates ambulance fare based on vehicle type and distance.
 * @param vehicleType The ambulance vehicle type.
 * @param distanceKm Estimated or actual trip distance in km.
 * @returns Breakdown with baseFare, perKmRate, and estimated total.
 */
export function calculateAmbulanceFare(
  vehicleType: AmbulanceVehicleType,
  distanceKm?: number
): { baseFare: number; perKmRate: number; estimatedTotal: number } {
  const pricing = AMBULANCE_PRICING[vehicleType];
  if (!pricing) {
    throw new Error(`Invalid ambulance vehicle type: ${vehicleType}`);
  }

  const estimatedTotal = distanceKm
    ? pricing.baseFare + (distanceKm * pricing.perKmRate)
    : pricing.baseFare;

  return {
    baseFare: pricing.baseFare,
    perKmRate: pricing.perKmRate,
    estimatedTotal: Math.round(estimatedTotal * 100) / 100,
  };
}

export function calculateDoctorConsultationFare(consultationType: 'VIDEO' | 'HOME_VISIT'): number {
  if (consultationType === 'HOME_VISIT') {
    return 1500; // Base rate for home visit (provider settings: v2)
  }
  return 800; // Base rate for video consultation (provider settings: v2)
}
