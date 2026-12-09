import { calculateBookingAmount, calculateHaversineDistance, TARIFFS } from '../../../src/utils/pricing';
import { ServiceType } from '@prisma/client';

describe('Pricing Utilities', () => {
  describe('TARIFFS', () => {
    it('should have pricing for all service types', () => {
      const serviceTypes = Object.values(ServiceType);
      serviceTypes.forEach((type) => {
        expect(TARIFFS[type]).toBeDefined();
        expect(typeof TARIFFS[type]).toBe('number');
      });
    });

    it('should have correct base rates for known services', () => {
      expect(TARIFFS[ServiceType.DOCTOR_VISIT]).toBe(1200);
      expect(TARIFFS[ServiceType.NURSE_VISIT]).toBe(600);
      expect(TARIFFS[ServiceType.PHYSIOTHERAPY]).toBe(800);
      expect(TARIFFS[ServiceType.CARETAKER]).toBe(1500);
      expect(TARIFFS[ServiceType.INJECTION]).toBe(250);
      expect(TARIFFS[ServiceType.AMBULANCE]).toBe(1800);
      expect(TARIFFS[ServiceType.LAB_TEST]).toBe(500);
    });

    it('should have zero rate for non-tariffed services', () => {
      expect(TARIFFS[ServiceType.MEDICAL_EQUIPMENT]).toBe(0);
      expect(TARIFFS[ServiceType.MEDICINE_ORDER]).toBe(0);
    });
  });

  describe('calculateBookingAmount', () => {
    it('should return correct amount for each service type', () => {
      expect(calculateBookingAmount(ServiceType.DOCTOR_VISIT)).toBe(1200);
      expect(calculateBookingAmount(ServiceType.NURSE_VISIT)).toBe(600);
      expect(calculateBookingAmount(ServiceType.AMBULANCE)).toBe(1800);
    });

    it('should return 0 for equipment and medicine orders', () => {
      expect(calculateBookingAmount(ServiceType.MEDICAL_EQUIPMENT)).toBe(0);
      expect(calculateBookingAmount(ServiceType.MEDICINE_ORDER)).toBe(0);
    });

    it('should throw for an invalid service type', () => {
      expect(() => calculateBookingAmount('INVALID_TYPE' as ServiceType)).toThrow(
        /Invalid or unsupported service type/
      );
    });
  });

  describe('calculateHaversineDistance', () => {
    it('should return 0 for the same point', () => {
      const distance = calculateHaversineDistance(12.9716, 77.5946, 12.9716, 77.5946);
      expect(distance).toBeCloseTo(0, 5);
    });

    it('should calculate correct distance for known coordinates', () => {
      // Bangalore to Chennai ≈ 290–310 km
      const distance = calculateHaversineDistance(12.9716, 77.5946, 13.0827, 80.2707);
      expect(distance).toBeGreaterThan(280);
      expect(distance).toBeLessThan(320);
    });

    it('should handle negative coordinates', () => {
      // Buenos Aires (-34.6, -58.4) to São Paulo (-23.5, -46.6)
      const distance = calculateHaversineDistance(-34.6037, -58.3816, -23.5505, -46.6333);
      expect(distance).toBeGreaterThan(1500);
      expect(distance).toBeLessThan(2000);
    });

    it('should handle cross-hemisphere coordinates', () => {
      // London (51.5, -0.1) to Tokyo (35.7, 139.7)
      const distance = calculateHaversineDistance(51.5074, -0.1278, 35.6762, 139.6503);
      expect(distance).toBeGreaterThan(9000);
      expect(distance).toBeLessThan(10000);
    });

    it('should be symmetric', () => {
      const d1 = calculateHaversineDistance(12.9716, 77.5946, 13.0827, 80.2707);
      const d2 = calculateHaversineDistance(13.0827, 80.2707, 12.9716, 77.5946);
      expect(d1).toBeCloseTo(d2, 5);
    });
  });
});
