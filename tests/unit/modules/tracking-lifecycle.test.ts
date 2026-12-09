const mockPrisma = {
  staffProfile: { findUnique: jest.fn() }, serviceBooking: { update: jest.fn() },
};
const mockTracking = {
  cacheStaffLocation: jest.fn(), calculateETA: jest.fn(),
  getActiveTrackingBooking: jest.fn(), getAnyBookingForTracking: jest.fn(),
};
const mockEmit = jest.fn();
const mockIO = { to: jest.fn(() => ({ emit: mockEmit })) };
jest.mock('../../../src/utils/prisma', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../src/config/socket', () => ({ getIO: () => mockIO }));
jest.mock('../../../src/utils/logger', () => ({ __esModule: true, default: {} }));
jest.mock('../../../src/modules/tracking/tracking.service', () => mockTracking);
import { TrackingController } from '../../../src/modules/tracking/tracking.controller';
import { isFreshTrackingFix } from '../../../src/modules/tracking/tracking-policy';

describe('live locations are shared only during a journey', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPrisma.staffProfile.findUnique.mockResolvedValue({ id: 'staff-1' });
    mockTracking.calculateETA.mockReturnValue(3);
  });
  const booking = (status: string) => ({ id: 'booking-1', status, staffId: 'staff-1',
    bookingType: 'SERVICE', startLocationLat: 12.91, startLocationLng: 77.67,
    patient: { user: { id: 'patient-1' } } });
  const update = async () => {
    const req: any = { user: { id: 'doctor-1', role: 'STAFF' },
      body: { bookingId: 'booking-1', lat: 12.92, lng: 77.68 } };
    const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();
    await TrackingController.updateLiveLocation(req, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  };
  it.each(['ACCEPTED', 'PENDING', 'ARRIVED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED', 'EXPIRED'])(
    '%s locations cannot draw a route or calculate ETA', async status => {
      mockTracking.getAnyBookingForTracking.mockResolvedValue(booking(status));
      await update();
      expect(mockTracking.cacheStaffLocation).toHaveBeenCalled();
      expect(mockTracking.calculateETA).not.toHaveBeenCalled();
      expect(mockEmit).not.toHaveBeenCalled();
      expect(mockPrisma.serviceBooking.update).not.toHaveBeenCalled();
    });
  it('ON_THE_WAY emits ETA immediately from the live fix, without a road API', async () => {
    mockTracking.getAnyBookingForTracking.mockResolvedValue(booking('ON_THE_WAY'));
    await update();
    expect(mockEmit).toHaveBeenCalledWith('tracking:location', expect.objectContaining({
      bookingId: 'booking-1', etaMinutes: 3, lat: 12.92, lng: 77.68,
    }));
    expect(mockPrisma.serviceBooking.update).toHaveBeenCalledTimes(1);
  });
  it('reopening tracking rejects old provider coordinates', () => {
    const now = 1_800_000;
    expect(isFreshTrackingFix(String(now - 20_000), now)).toBe(true);
    expect(isFreshTrackingFix(String(now - 180_000), now)).toBe(false);
    expect(isFreshTrackingFix('invalid', now)).toBe(false);
  });
});
