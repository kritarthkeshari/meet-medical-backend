import request from 'supertest';
import app from '../../src/app';
import {
  createTestPatient,
  createTestAdmin,
  getAuthToken,
  cleanupDB,
} from '../helpers/test-helpers';

describe('Family E2E', () => {
  let patient1Token: string;
  let patient2Token: string;
  let patient1Data: Awaited<ReturnType<typeof createTestPatient>>;
  let patient2Data: Awaited<ReturnType<typeof createTestPatient>>;

  beforeAll(async () => {
    await cleanupDB();
    patient1Data = await createTestPatient({ phone: '+919300000001', name: 'Patient 1' });
    patient2Data = await createTestPatient({ phone: '+919300000002', name: 'Patient 2' });
    patient1Token = await getAuthToken('+919300000001');
    patient2Token = await getAuthToken('+919300000002');
  });

  afterAll(async () => {
    await cleanupDB();
  });

  let memberId: string;

  describe('POST /api/v1/family/members', () => {
    it('should add a family member by phone', async () => {
      const res = await request(app)
        .post('/api/v1/family/members')
        .set('Authorization', `Bearer ${patient1Token}`)
        .send({ memberPhone: '+919300000002', relationship: 'Spouse' });

      expect(res.status).toBe(201);
      expect(res.body.data.member.relationship).toBe('Spouse');
      memberId = res.body.data.member.id;
    });

    it('should reject duplicate family link', async () => {
      const res = await request(app)
        .post('/api/v1/family/members')
        .set('Authorization', `Bearer ${patient1Token}`)
        .send({ memberPhone: '+919300000002', relationship: 'Spouse' });

      expect(res.status).toBe(409);
    });

    it('should reject self-referencing link', async () => {
      const res = await request(app)
        .post('/api/v1/family/members')
        .set('Authorization', `Bearer ${patient1Token}`)
        .send({ memberPhone: '+919300000001', relationship: 'Self' });

      expect(res.status).toBe(400);
    });
  });

  describe('GET /api/v1/family/members', () => {
    it('should list all family members', async () => {
      const res = await request(app)
        .get('/api/v1/family/members')
        .set('Authorization', `Bearer ${patient1Token}`);

      expect(res.status).toBe(200);
      expect(res.body.data.members).toHaveLength(1);
    });
  });

  describe('PUT /api/v1/family/members/:id', () => {
    it('should update relationship and EMR access', async () => {
      const res = await request(app)
        .put(`/api/v1/family/members/${memberId}`)
        .set('Authorization', `Bearer ${patient1Token}`)
        .send({ relationship: 'Partner', canViewEMR: true });

      expect(res.status).toBe(200);
    });

    it('should reject update by non-owner', async () => {
      const res = await request(app)
        .put(`/api/v1/family/members/${memberId}`)
        .set('Authorization', `Bearer ${patient2Token}`)
        .send({ relationship: 'Sibling' });

      expect(res.status).toBe(403);
    });
  });

  describe('DELETE /api/v1/family/members/:id', () => {
    it('should reject delete by non-owner', async () => {
      const res = await request(app)
        .delete(`/api/v1/family/members/${memberId}`)
        .set('Authorization', `Bearer ${patient2Token}`);

      expect(res.status).toBe(403);
    });

    it('should delete family member link', async () => {
      const res = await request(app)
        .delete(`/api/v1/family/members/${memberId}`)
        .set('Authorization', `Bearer ${patient1Token}`);

      expect(res.status).toBe(200);
    });
  });
});
