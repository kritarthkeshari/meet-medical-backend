import express, { NextFunction, Request, Response } from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';

const mockPrisma: any = {
  user: { findUnique: jest.fn() }, patientProfile: { findUnique: jest.fn() },
  staffProfile: { findUnique: jest.fn(), update: jest.fn() },
  nursingService: { findUnique: jest.fn(), update: jest.fn() },
  serviceBooking: { findFirst: jest.fn(), findMany: jest.fn() },
  nursingRequest: { findFirst: jest.fn(), findMany: jest.fn() },
  doctorBooking: { findFirst: jest.fn() },
  review: { findFirst: jest.fn(), findUnique: jest.fn(), findMany: jest.fn(), create: jest.fn(), update: jest.fn(), aggregate: jest.fn() },
  $transaction: jest.fn(), $executeRaw: jest.fn(),
};
jest.mock('../../../../src/utils/prisma', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../../src/config', () => ({ __esModule: true, default: { JWT_SECRET: 'rating-test-only' } }));
jest.mock('../../../../src/utils/logger', () => ({ __esModule: true, default: { info: jest.fn() } }));
import reviewsRouter from '../../../../src/modules/reviews/reviews.routes';
import { servicePresentation } from '../../../../src/modules/nursing/service-presentation';

const bookingId = '11111111-1111-4111-8111-111111111111';
const staffId = '22222222-2222-4222-8222-222222222222';
const serviceId = '33333333-3333-4333-8333-333333333333';
const reviewId = '44444444-4444-4444-8444-444444444444';
const token = (role: string) => jwt.sign({ userId: role.toLowerCase(), role, phone: '+910000000000' }, 'rating-test-only');

describe('Reviews HTTP contract with isolated repository', () => {
  const app = express();
  app.use(express.json());
  app.use('/reviews', reviewsRouter);
  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    res.status(err.statusCode || 500).json({ message: err.message });
  });
  let rows: any[];
  let service: any;
  let completed: boolean;

  beforeEach(() => {
    rows = [];
    completed = true;
    service = { id: serviceId, name: 'Injection', rating: 0, reviewCount: 0, bookedCount: 1, eta: '15–20 min' };
    mockPrisma.user.findUnique.mockImplementation(async ({ where }: any) => ({ id: where.id, role: where.id.toUpperCase(), status: 'ACTIVE' }));
    mockPrisma.patientProfile.findUnique.mockResolvedValue({ id: 'patient-profile' });
    mockPrisma.serviceBooking.findFirst.mockResolvedValue(null);
    mockPrisma.serviceBooking.findMany.mockResolvedValue([]);
    mockPrisma.doctorBooking.findFirst.mockResolvedValue(null);
    mockPrisma.nursingRequest.findFirst.mockImplementation(async ({ where }: any) =>
      completed && where.id === bookingId && where.patientId === 'patient-profile'
        ? { id: bookingId, nurseId: staffId, nursingServiceId: serviceId } : null);
    mockPrisma.nursingRequest.findMany.mockImplementation(async () => rows.length ? [] : [{
      id: bookingId, updatedAt: new Date(), nursingServiceId: serviceId,
      nursingService: { name: 'Injection' }, nurse: { id: staffId, user: { name: 'Nurse' } },
    }]);
    mockPrisma.staffProfile.findUnique.mockResolvedValue({ id: staffId });
    mockPrisma.staffProfile.update.mockResolvedValue({});
    mockPrisma.nursingService.findUnique.mockImplementation(async () => ({ ...service }));
    mockPrisma.nursingService.update.mockImplementation(async ({ data }: any) => Object.assign(service, data));
    mockPrisma.review.findFirst.mockImplementation(async () => rows[0] ?? null);
    mockPrisma.review.findUnique.mockImplementation(async () => rows[0] ?? null);
    mockPrisma.review.findMany.mockImplementation(async ({ where }: any) => rows.filter(r => !where.status || r.status === where.status));
    mockPrisma.review.create.mockImplementation(async ({ data }: any) => {
      const row = { id: reviewId, ...data, createdAt: new Date(), patient: { user: { name: 'Patient' } } };
      rows.push(row); return row;
    });
    mockPrisma.review.update.mockImplementation(async ({ data }: any) => Object.assign(rows[0], data));
    mockPrisma.review.aggregate.mockImplementation(async ({ _avg }: any) => {
      const field = _avg.providerRating ? 'providerRating' : 'rating';
      const approved = rows.filter(r => r.status === 'APPROVED');
      return { _avg: { [field]: approved.length ? approved.reduce((sum, r) => sum + r[field], 0) / approved.length : null }, _count: { _all: approved.length } };
    });
    mockPrisma.$transaction.mockImplementation(async (fn: any) => fn(mockPrisma));
    mockPrisma.$executeRaw.mockResolvedValue(1);
  });

  it('completed visit → two scores → genuine averages → dummy → override → real → moderation', async () => {
    const eligible = await request(app).get(`/reviews/reviewable?serviceId=${serviceId}`).set('Authorization', `Bearer ${token('PATIENT')}`);
    expect(eligible.body.data.bookings[0]).toMatchObject({ bookingId, staffProfileId: staffId, serviceId });
    const saved = await request(app).post('/reviews').set('Authorization', `Bearer ${token('PATIENT')}`)
      .send({ bookingId, staffProfileId: staffId, rating: 2, providerRating: 5, comment: 'Different scores' });
    expect(saved.status).toBe(201);
    expect(saved.body.data).toMatchObject({ rating: 2, providerRating: 5, status: 'APPROVED' });
    expect(service).toMatchObject({ rating: 2, reviewCount: 1 });
    expect(mockPrisma.staffProfile.update).toHaveBeenCalledWith({ where: { id: staffId }, data: { rating: 5 } });
    const read = () => request(app).get(`/reviews/service/${serviceId}`);
    expect((await read()).body.data).toMatchObject({ averageRating: 2, reviewCount: 1, ratingSource: 'REAL' });
    expect((await request(app).get(`/reviews/staff/${staffId}`)).body.data[0].rating).toBe(5);
    service.ratingConfig = { dummyEnabled: true, dummyAverage: 4.6, dummyCount: 200, overrideEnabled: true, overrideAverage: 4.8 };
    expect((await read()).body.data).toMatchObject({ averageRating: 4.6, reviewCount: 200, realRating: 2, realReviewCount: 1 });
    expect(servicePresentation(service).rating).toBe(4.6);
    service.ratingConfig.dummyEnabled = false;
    expect((await read()).body.data).toMatchObject({ averageRating: 4.8, reviewCount: 1, ratingSource: 'ADMIN_OVERRIDE' });
    service.ratingConfig.overrideEnabled = false;
    expect((await read()).body.data).toMatchObject({ averageRating: 2, reviewCount: 1, service: { eta: '15–20 min' } });
    const mine = await request(app).get('/reviews/mine').set('Authorization', `Bearer ${token('PATIENT')}`);
    expect(mine.body.data.bookingIds).toEqual([bookingId]);
    const duplicate = await request(app).post('/reviews').set('Authorization', `Bearer ${token('PATIENT')}`).send({ bookingId, rating: 4, providerRating: 4 });
    expect(duplicate.status).toBe(400);
    const rejected = await request(app).patch(`/reviews/admin/${reviewId}/status`).set('Authorization', `Bearer ${token('ADMIN')}`).send({ status: 'REJECTED' });
    expect(rejected.status).toBe(200);
    expect((await read()).body.data).toMatchObject({ averageRating: 0, reviewCount: 0, reviews: [] });
    expect(servicePresentation(service)).toMatchObject({ rating: 0, reviewCount: 0 });
  });

  it('requires completion and rejects invalid, missing, or unauthorized scores', async () => {
    const post = (data: any, role = 'PATIENT') => request(app).post('/reviews').set('Authorization', `Bearer ${token(role)}`).send(data);
    completed = false;
    expect((await post({ bookingId, rating: 5, providerRating: 5 })).status).toBe(400);
    completed = true;
    expect((await post({ bookingId, rating: 4, providerRating: 6 })).status).toBe(400);
    expect((await post({ bookingId, rating: 4.5, providerRating: 5 })).status).toBe(400);
    expect((await post({ bookingId, providerRating: 5 })).status).toBe(400);
    expect((await post({ bookingId, rating: 4 }, 'STAFF')).status).toBe(403);
    expect((await request(app).post('/reviews').send({ bookingId, rating: 4 })).status).toBe(401);
    expect(rows).toHaveLength(0);
  });
});
