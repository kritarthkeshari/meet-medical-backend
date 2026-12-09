import request from 'supertest';
import app from '../../src/app';
import prisma from '../../src/utils/prisma';
import {
  createTestPatient,
  createTestStaff,
  createTestAdmin,
  createTestVendor,
  getAuthToken,
  seedBooking,
  cleanupDB,
} from '../helpers/test-helpers';

describe('Reviews E2E', () => {
  let patientToken: string;
  let staffToken: string;
  let adminToken: string;
  let patientData: Awaited<ReturnType<typeof createTestPatient>>;
  let staffData: Awaited<ReturnType<typeof createTestStaff>>;

  beforeAll(async () => {
    await cleanupDB();
    patientData = await createTestPatient({ phone: '+919100000001' });
    staffData = await createTestStaff({ phone: '+919100000002' });
    const admin = await createTestAdmin({ phone: '+919100000003' });
    patientToken = await getAuthToken('+919100000001');
    staffToken = await getAuthToken('+919100000002');
    adminToken = await getAuthToken('+919100000003');
  });

  afterAll(async () => {
    await cleanupDB();
  });

  describe('POST /api/v1/reviews', () => {
    it('should reject review without completed booking', async () => {
      const res = await request(app)
        .post('/api/v1/reviews')
        .set('Authorization', `Bearer ${patientToken}`)
        .send({
          staffProfileId: staffData.staffProfileId,
          bookingId: '00000000-0000-0000-0000-000000000000',
          rating: 5,
          comment: 'Great!',
        });

      expect(res.status).toBe(400);
    });

    it('should allow review after completed booking', async () => {
      // Seed a COMPLETED booking
      const booking = await seedBooking(patientData.patientProfileId, {
        status: 'COMPLETED' as any,
        isPaid: true,
        staffId: staffData.staffProfileId,
      });

      const res = await request(app)
        .post('/api/v1/reviews')
        .set('Authorization', `Bearer ${patientToken}`)
        .send({
          staffProfileId: staffData.staffProfileId,
          bookingId: booking.id,
          rating: 5,
          comment: 'Excellent service!',
        });

      expect(res.status).toBe(201);
      expect(res.body.data.rating).toBe(5);
      expect(res.body.data.status).toBe('APPROVED');
    });

    it('should reject duplicate review for same booking', async () => {
      // Try to review the same booking again
      const bookings = await require('../../src/utils/prisma').default.serviceBooking.findFirst({
        where: { patientId: patientData.patientProfileId, status: 'COMPLETED' },
      });

      const res = await request(app)
        .post('/api/v1/reviews')
        .set('Authorization', `Bearer ${patientToken}`)
        .send({
          staffProfileId: staffData.staffProfileId,
          bookingId: bookings.id,
          rating: 4,
        });

      expect(res.status).toBe(400);
    });
  });

  describe('GET /api/v1/reviews/staff/:staffId', () => {
    it('should return only approved reviews', async () => {
      const res = await request(app)
        .get(`/api/v1/reviews/staff/${staffData.staffProfileId}`)
        .set('Authorization', `Bearer ${patientToken}`);

      expect(res.status).toBe(200);
      // Completed reviews are approved immediately.
      expect(res.body.data).toHaveLength(1);
    });
  });

  describe('Home-care ratings and ETA lifecycle', () => {
    it('persists admin settings and separates provider and service ratings across all public views', async () => {
      const config = { dummyEnabled: true, dummyAverage: 4.6, dummyCount: 250,
        overrideEnabled: false, overrideAverage: 4.8 };
      const created = await request(app).post('/api/v1/admin/nursing-services')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ name: 'Rating lifecycle test', type: 'QUICK', basePrice: 500,
          eta: '15–20 min', ratingConfig: config });
      expect(created.status).toBe(201);
      const id = created.body.data.service.id;
      const publicDetail = () => request(app).get(`/api/v1/nursing/services/${id}`);
      const reviews = () => request(app).get(`/api/v1/reviews/service/${id}`);
      const patch = (body: Record<string, unknown>, auth = adminToken) => request(app)
        .patch(`/api/v1/admin/nursing-services/${id}`).set('Authorization', `Bearer ${auth}`).send(body);
      expect((await publicDetail()).body.data.service).toMatchObject({ rating: 4.6, reviewCount: 250, eta: '15–20 min' });
      expect((await reviews()).body.data).toMatchObject({ averageRating: 4.6, reviewCount: 250 });

      const booking = await seedBooking(patientData.patientProfileId, {
        status: 'COMPLETED', staffId: staffData.staffProfileId, isPaid: true,
      });
      await prisma.serviceBooking.update({ where: { id: booking.id }, data: { notes: JSON.stringify({ nursingServiceId: id }) } });
      const saved = await request(app).post('/api/v1/reviews').set('Authorization', `Bearer ${patientToken}`)
        .send({ bookingId: booking.id, staffProfileId: staffData.staffProfileId, rating: 2, providerRating: 5 });
      expect(saved.status).toBe(201);
      expect(saved.body.data).toMatchObject({ rating: 2, providerRating: 5, nursingServiceId: id });
      expect((await prisma.nursingService.findUnique({ where: { id } }))).toMatchObject({ rating: 2, reviewCount: 1 });
      expect((await reviews()).body.data).toMatchObject({ averageRating: 4.6, reviewCount: 250, realRating: 2, realReviewCount: 1 });

      expect((await patch({ ratingConfig: { ...config, dummyEnabled: false } })).status).toBe(200);
      expect((await publicDetail()).body.data.service).toMatchObject({ rating: 2, reviewCount: 1 });
      expect((await patch({ ratingConfig: { ...config, dummyEnabled: false, overrideEnabled: true } })).status).toBe(200);
      expect((await publicDetail()).body.data.service).toMatchObject({ rating: 4.8, reviewCount: 1 });
      expect((await reviews()).body.data).toMatchObject({ averageRating: 4.8, reviewCount: 1 });
      const listing = await request(app).get('/api/v1/nursing/services');
      expect(listing.body.data.services.find((s: any) => s.id === id)).toMatchObject({ rating: 4.8, reviewCount: 1, eta: '15–20 min' });
      expect((await patch({ eta: '30–40 min' })).status).toBe(200);
      expect((await publicDetail()).body.data.service).toMatchObject({ rating: 4.8, eta: '30–40 min' });
      expect((await patch({ ratingConfig: { ...config, dummyAverage: 6 } })).status).toBe(400);
      expect((await patch({ eta: 'bad' }, patientToken)).status).toBe(403);

      expect((await patch({ ratingConfig: { ...config, dummyEnabled: false }, eta: null })).status).toBe(200);
      const rejected = await request(app).patch(`/api/v1/reviews/admin/${saved.body.data.id}/status`)
        .set('Authorization', `Bearer ${adminToken}`).send({ status: 'REJECTED' });
      expect(rejected.status).toBe(200);
      expect((await publicDetail()).body.data.service).toMatchObject({ rating: 0, reviewCount: 0, eta: null });
      expect((await reviews()).body.data).toMatchObject({ averageRating: 0, reviewCount: 0, reviews: [] });
    });
  });
});
