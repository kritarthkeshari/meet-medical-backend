import request from 'supertest';
import app from '../../src/app';
import {
  createTestPatient,
  createTestAdmin,
  getAuthToken,
  seedSubscription,
  cleanupDB,
} from '../helpers/test-helpers';

describe('Subscriptions E2E', () => {
  let patientToken: string;
  let adminToken: string;
  let patientData: Awaited<ReturnType<typeof createTestPatient>>;

  beforeAll(async () => {
    await cleanupDB();
    patientData = await createTestPatient({ phone: '+919200000001' });
    await createTestAdmin({ phone: '+919200000002' });
    patientToken = await getAuthToken('+919200000001');
    adminToken = await getAuthToken('+919200000002');
  });

  afterAll(async () => {
    await cleanupDB();
  });

  describe('GET /api/v1/subscriptions/plans', () => {
    it('should return available subscription plans', async () => {
      const res = await request(app)
        .get('/api/v1/subscriptions/plans')
        .set('Authorization', `Bearer ${patientToken}`);

      expect(res.status).toBe(200);
      expect(res.body.data.plans.length).toBeGreaterThanOrEqual(3);
      expect(res.body.data.plans[0]).toHaveProperty('planName');
      expect(res.body.data.plans[0]).toHaveProperty('price');
    });
  });

  describe('POST /api/v1/subscriptions/subscribe', () => {
    it('should subscribe to a valid plan', async () => {
      const res = await request(app)
        .post('/api/v1/subscriptions/subscribe')
        .set('Authorization', `Bearer ${patientToken}`)
        .send({ planName: 'DOCNITY Prime' });

      expect(res.status).toBe(201);
      expect(res.body.data.subscription.planName).toBe('DOCNITY Prime');
      expect(res.body.data.subscription.isActive).toBe(true);
    });

    it('should reject duplicate active subscription', async () => {
      const res = await request(app)
        .post('/api/v1/subscriptions/subscribe')
        .set('Authorization', `Bearer ${patientToken}`)
        .send({ planName: 'DOCNITY Prime' });

      expect(res.status).toBe(409);
    });

    it('should reject invalid plan name', async () => {
      const res = await request(app)
        .post('/api/v1/subscriptions/subscribe')
        .set('Authorization', `Bearer ${patientToken}`)
        .send({ planName: 'Nonexistent Plan' });

      expect(res.status).toBe(400);
    });
  });

  describe('GET /api/v1/subscriptions/my', () => {
    it('should return patient subscriptions', async () => {
      const res = await request(app)
        .get('/api/v1/subscriptions/my')
        .set('Authorization', `Bearer ${patientToken}`);

      expect(res.status).toBe(200);
      expect(res.body.data.subscriptions.length).toBeGreaterThanOrEqual(1);
    });
  });

  describe('POST /api/v1/subscriptions/:id/cancel', () => {
    it('should cancel an active subscription', async () => {
      // Find the active subscription
      const myRes = await request(app)
        .get('/api/v1/subscriptions/my')
        .set('Authorization', `Bearer ${patientToken}`);

      const subId = myRes.body.data.subscriptions[0].id;

      const res = await request(app)
        .post(`/api/v1/subscriptions/${subId}/cancel`)
        .set('Authorization', `Bearer ${patientToken}`);

      expect(res.status).toBe(200);
      expect(res.body.data.subscription.isActive).toBe(false);
    });
  });
});
