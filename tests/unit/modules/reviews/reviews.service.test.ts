const mockPrisma = {
  $transaction: jest.fn(),
  $executeRaw: jest.fn(),
  staffProfile: { findUnique: jest.fn(), update: jest.fn() },
  nursingService: { update: jest.fn() },
  serviceBooking: { findFirst: jest.fn() },
  nursingRequest: { findFirst: jest.fn() },
  doctorBooking: { findFirst: jest.fn() },
  review: {
    findUnique: jest.fn(),
    findFirst: jest.fn(),
    findMany: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
    aggregate: jest.fn(),
  },
};

jest.mock('../../../../src/utils/prisma', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../../src/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import {
  createReview,
  getStaffReviews,
  updateReviewStatus,
  getAdminReviews,
} from '../../../../src/modules/reviews/reviews.service';

/** No booking of any kind matches — the default for most tests. */
function noBookings() {
  mockPrisma.serviceBooking.findFirst.mockResolvedValue(null);
  mockPrisma.nursingRequest.findFirst.mockResolvedValue(null);
  mockPrisma.doctorBooking.findFirst.mockResolvedValue(null);
}

/** Nothing has been reviewed yet, and rating aggregates come back empty. */
function cleanSlate() {
  mockPrisma.review.findFirst.mockResolvedValue(null);
  mockPrisma.review.aggregate.mockResolvedValue({ _avg: { rating: null, providerRating: null }, _count: { _all: 0 } });
  mockPrisma.staffProfile.findUnique.mockResolvedValue({ id: 's1' });
  mockPrisma.staffProfile.update.mockResolvedValue({});
  mockPrisma.nursingService.update.mockResolvedValue({});
}

describe('Reviews Service', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPrisma.$transaction.mockImplementation(async (fn: any) => fn(mockPrisma));
    mockPrisma.$executeRaw.mockResolvedValue(1);
    noBookings();
    cleanSlate();
  });

  describe('createReview — resolving the booking', () => {
    it('rejects when no completed booking of any kind matches', async () => {
      await expect(createReview('p1', 's1', 'b1', 5)).rejects.toThrow(/after it has been completed/);
    });

    it('accepts a completed ServiceBooking', async () => {
      mockPrisma.serviceBooking.findFirst.mockResolvedValue({ id: 'b1', staffId: 's1', notes: null });
      mockPrisma.review.create.mockResolvedValue({ id: 'r1', rating: 5, status: 'APPROVED' });

      await createReview('p1', 's1', 'b1', 5, 'Great service!');

      expect(mockPrisma.review.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ bookingId: 'b1', staffProfileId: 's1' }),
        })
      );
    });

    it('accepts a completed NursingRequest — previously impossible', async () => {
      mockPrisma.nursingRequest.findFirst.mockResolvedValue({
        id: 'n1', nurseId: 's1', nursingServiceId: 'svc1',
      });
      mockPrisma.review.create.mockResolvedValue({ id: 'r1', rating: 4, status: 'APPROVED' });

      await createReview('p1', 's1', 'n1', 4);

      expect(mockPrisma.review.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ nursingRequestId: 'n1', staffProfileId: 's1' }),
        })
      );
    });

    it('accepts a completed DoctorBooking', async () => {
      mockPrisma.doctorBooking.findFirst.mockResolvedValue({
        id: 'd1', doctor: { staffProfileId: 's1' },
      });
      mockPrisma.review.create.mockResolvedValue({ id: 'r1', rating: 5, status: 'APPROVED' });

      await createReview('p1', 's1', 'd1', 5);

      expect(mockPrisma.review.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ doctorBookingId: 'd1', staffProfileId: 's1' }),
        })
      );
    });

    it('reads the service id out of the ServiceBooking notes blob', async () => {
      mockPrisma.serviceBooking.findFirst.mockResolvedValue({
        id: 'b1', staffId: 's1', notes: JSON.stringify({ nursingServiceId: 'svc9' }),
      });
      mockPrisma.review.create.mockResolvedValue({ id: 'r1', rating: 5, status: 'APPROVED' });

      await createReview('p1', 's1', 'b1', 5);

      expect(mockPrisma.nursingService.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'svc9' } })
      );
    });

    it('survives an unparseable notes blob', async () => {
      mockPrisma.serviceBooking.findFirst.mockResolvedValue({
        id: 'b1', staffId: 's1', notes: 'legacy plain text',
      });
      mockPrisma.review.create.mockResolvedValue({ id: 'r1', rating: 5, status: 'APPROVED' });

      await expect(createReview('p1', 's1', 'b1', 5)).resolves.toBeDefined();
      expect(mockPrisma.nursingService.update).not.toHaveBeenCalled();
    });
  });

  describe('createReview — guards', () => {
    it('rejects a provider who did not carry out the booking', async () => {
      mockPrisma.serviceBooking.findFirst.mockResolvedValue({ id: 'b1', staffId: 's1', notes: null });

      await expect(createReview('p1', 'someone-else', 'b1', 5)).rejects.toThrow(
        /did not carry out that booking/
      );
    });

    it('rejects a duplicate review for the same booking', async () => {
      mockPrisma.serviceBooking.findFirst.mockResolvedValue({ id: 'b1', staffId: 's1', notes: null });
      mockPrisma.review.findFirst.mockResolvedValue({ id: 'existing' });

      await expect(createReview('p1', 's1', 'b1', 5)).rejects.toThrow(/already submitted/);
    });

    it('rejects when the staff profile has vanished', async () => {
      mockPrisma.serviceBooking.findFirst.mockResolvedValue({ id: 'b1', staffId: 's1', notes: null });
      mockPrisma.staffProfile.findUnique.mockResolvedValue(null);

      await expect(createReview('p1', 's1', 'b1', 5)).rejects.toThrow(/Staff profile not found/);
    });
  });

  describe('createReview — rating application', () => {
    it('stores the review as APPROVED so it counts immediately', async () => {
      mockPrisma.serviceBooking.findFirst.mockResolvedValue({ id: 'b1', staffId: 's1', notes: null });
      mockPrisma.review.create.mockResolvedValue({ id: 'r1', rating: 5, status: 'APPROVED' });

      await createReview('p1', 's1', 'b1', 5);

      expect(mockPrisma.review.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: 'APPROVED' }) })
      );
    });

    it('writes the recalculated average onto the provider', async () => {
      mockPrisma.serviceBooking.findFirst.mockResolvedValue({ id: 'b1', staffId: 's1', notes: null });
      mockPrisma.review.create.mockResolvedValue({ id: 'r1', rating: 4, status: 'APPROVED' });
      mockPrisma.review.aggregate.mockResolvedValue({ _avg: { rating: 4.5, providerRating: 4.5 }, _count: { _all: 2 } });

      await createReview('p1', 's1', 'b1', 4);

      expect(mockPrisma.staffProfile.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 's1' }, data: { rating: 4.5 } })
      );
    });

    it('also updates the service average for a nursing job', async () => {
      mockPrisma.nursingRequest.findFirst.mockResolvedValue({
        id: 'n1', nurseId: 's1', nursingServiceId: 'svc1',
      });
      mockPrisma.review.create.mockResolvedValue({ id: 'r1', rating: 4, status: 'APPROVED' });
      mockPrisma.review.aggregate.mockResolvedValue({ _avg: { rating: 4, providerRating: 4 }, _count: { _all: 1 } });

      await createReview('p1', 's1', 'n1', 4);

      expect(mockPrisma.nursingService.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'svc1' }, data: { rating: 4, reviewCount: 1 } })
      );
    });

    it('resets the average to 0 when nothing is approved', async () => {
      mockPrisma.serviceBooking.findFirst.mockResolvedValue({ id: 'b1', staffId: 's1', notes: null });
      mockPrisma.review.create.mockResolvedValue({ id: 'r1', rating: 5, status: 'APPROVED' });
      mockPrisma.review.aggregate.mockResolvedValue({ _avg: { rating: null, providerRating: null }, _count: { _all: 0 } });

      await createReview('p1', 's1', 'b1', 5);

      expect(mockPrisma.staffProfile.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { rating: 0 } })
      );
    });
  });

  describe('independent service and provider ratings', () => {
    it('persists distinct scores and calculates each average from its own field', async () => {
      mockPrisma.nursingRequest.findFirst.mockResolvedValue({ id: 'n1', nurseId: 's1', nursingServiceId: 'svc1' });
      mockPrisma.review.create.mockResolvedValue({ id: 'r1', rating: 2, providerRating: 5 });
      mockPrisma.review.aggregate.mockImplementation(async ({ _avg }: any) => ({
        _avg: _avg.providerRating ? { providerRating: 5 } : { rating: 2 }, _count: { _all: 1 },
      }));
      await createReview('p1', 's1', 'n1', 2, 'Service was late; nurse was excellent', 5);
      expect(mockPrisma.review.create).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ rating: 2, providerRating: 5, nursingServiceId: 'svc1' }),
      }));
      expect(mockPrisma.staffProfile.update).toHaveBeenCalledWith({ where: { id: 's1' }, data: { rating: 5 } });
      expect(mockPrisma.nursingService.update).toHaveBeenCalledWith({ where: { id: 'svc1' }, data: { rating: 2, reviewCount: 1 } });
      expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
    });
    it('rates a service without inventing a provider', async () => {
      mockPrisma.nursingRequest.findFirst.mockResolvedValue({ id: 'n1', nurseId: null, nursingServiceId: 'svc1' });
      await createReview('p1', '', 'n1', 3);
      expect(mockPrisma.review.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ providerRating: null, staffProfileId: null }) }));
      expect(mockPrisma.staffProfile.update).not.toHaveBeenCalled();
    });
    it('rejects a provider score on an unassigned visit', async () => {
      mockPrisma.nursingRequest.findFirst.mockResolvedValue({ id: 'n1', nurseId: null, nursingServiceId: 'svc1' });
      await expect(createReview('p1', '', 'n1', 3, undefined, 5)).rejects.toThrow('No provider');
    });
    it.each([0, 6, 3.5, NaN])('rejects invalid service score %s', async value => {
      await expect(createReview('p1', 's1', 'n1', value)).rejects.toThrow('whole numbers');
    });
    it('propagates aggregate failures from the review transaction', async () => {
      mockPrisma.nursingRequest.findFirst.mockResolvedValue({ id: 'n1', nurseId: 's1', nursingServiceId: 'svc1' });
      mockPrisma.nursingService.update.mockRejectedValueOnce(new Error('database failure'));
      await expect(createReview('p1', 's1', 'n1', 2, undefined, 5)).rejects.toThrow('database failure');
      expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
    });
  });

  describe('getStaffReviews', () => {
    it('returns the provider score while preserving the service score', async () => {
      mockPrisma.review.findMany.mockResolvedValue([{ id: 'r1', rating: 2, providerRating: 5 }]);
      const rows = await getStaffReviews('s1');
      expect(rows[0]).toMatchObject({ rating: 5, serviceRating: 2 });
    });
    it('returns only APPROVED reviews', async () => {
      mockPrisma.review.findMany.mockResolvedValue([{ id: 'r1', status: 'APPROVED' }]);

      const result = await getStaffReviews('s1');

      expect(result).toHaveLength(1);
      expect(mockPrisma.review.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { staffProfileId: 's1', status: 'APPROVED' } })
      );
    });
  });

  describe('getAdminReviews', () => {
    it('returns everything when no status filter is given', async () => {
      mockPrisma.review.findMany.mockResolvedValue([{ id: 'r1' }, { id: 'r2' }]);

      const result = await getAdminReviews();

      expect(result).toHaveLength(2);
      expect(mockPrisma.review.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: {} }));
    });

    it('filters by status when provided', async () => {
      mockPrisma.review.findMany.mockResolvedValue([{ id: 'r1' }]);

      await getAdminReviews('PENDING' as any);

      expect(mockPrisma.review.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { status: 'PENDING' } })
      );
    });
  });

  describe('updateReviewStatus', () => {
    it('rejects if the review does not exist', async () => {
      mockPrisma.review.findUnique.mockResolvedValue(null);

      await expect(updateReviewStatus('r1', 'APPROVED' as any)).rejects.toThrow(/Review not found/);
    });

    it('recalculates the provider average on approval', async () => {
      mockPrisma.review.findUnique.mockResolvedValue({
        id: 'r1', staffProfileId: 's1', status: 'PENDING', nursingRequest: null,
      });
      mockPrisma.review.update.mockResolvedValue({ id: 'r1', status: 'APPROVED' });
      mockPrisma.review.aggregate.mockResolvedValue({ _avg: { rating: 4.5, providerRating: 4.5 }, _count: { _all: 2 } });

      const result = await updateReviewStatus('r1', 'APPROVED' as any);

      expect(result.status).toBe('APPROVED');
      expect(mockPrisma.staffProfile.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { rating: 4.5 } })
      );
    });

    it('recalculates on rejection too, so the score is taken back out', async () => {
      mockPrisma.review.findUnique.mockResolvedValue({
        id: 'r1', staffProfileId: 's1', status: 'APPROVED', nursingRequest: null,
      });
      mockPrisma.review.update.mockResolvedValue({ id: 'r1', status: 'REJECTED' });
      mockPrisma.review.aggregate.mockResolvedValue({ _avg: { rating: null, providerRating: null }, _count: { _all: 0 } });

      await updateReviewStatus('r1', 'REJECTED' as any);

      expect(mockPrisma.staffProfile.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { rating: 0 } })
      );
    });

    it('recalculates the service average when the review came from a nursing job', async () => {
      mockPrisma.review.findUnique.mockResolvedValue({
        id: 'r1',
        staffProfileId: 's1',
        status: 'PENDING',
        nursingRequest: { nursingServiceId: 'svc1' },
      });
      mockPrisma.review.update.mockResolvedValue({ id: 'r1', status: 'APPROVED' });
      mockPrisma.review.aggregate.mockResolvedValue({ _avg: { rating: 5, providerRating: 5 }, _count: { _all: 1 } });

      await updateReviewStatus('r1', 'APPROVED' as any);

      expect(mockPrisma.nursingService.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'svc1' }, data: { rating: 5, reviewCount: 1 } })
      );
    });
  });
});
