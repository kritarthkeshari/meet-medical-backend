import request from 'supertest';
import app from '../../src/app';
import prisma from '../../src/utils/prisma';
import bcrypt from 'bcryptjs';
import { Role, ServiceType, BookingStatus, VerificationStatus } from '@prisma/client';

describe('Bookings E2E Tests', () => {
  let patientToken: string;
  let staffToken: string;
  let adminToken: string;
  let patientId: string;
  let staffProfileId: string;

  beforeAll(async () => {
    // 1. Create a Patient
    const patientUser = await prisma.user.create({
      data: {
        name: 'John Patient',
        phone: '+1000000001',
        passwordHash: await bcrypt.hash('pass123', 10),
        role: Role.PATIENT,
        patientProfile: { create: {} },
      },
      include: { patientProfile: true },
    });
    patientId = patientUser.patientProfile!.id;

    // Login Patient to get token
    const pRes = await request(app).post('/api/v1/auth/login').send({ phone: '+1000000001', password: 'pass123' });
    patientToken = pRes.body.data.token;

    // 2. Create an Approved Staff Member
    const staffUser = await prisma.user.create({
      data: {
        name: 'Dr. Smith',
        phone: '+2000000002',
        passwordHash: await bcrypt.hash('pass123', 10),
        role: Role.STAFF,
        staffProfile: {
          create: {
            staffType: 'DOCTOR',
            verificationStatus: VerificationStatus.APPROVED, // Must be approved to accept bookings
          }
        },
      },
      include: { staffProfile: true },
    });
    staffProfileId = staffUser.staffProfile!.id;

    // Login Staff to get token
    const sRes = await request(app).post('/api/v1/auth/login').send({ phone: '+2000000002', password: 'pass123' });
    staffToken = sRes.body.data.token;

    // 3. Create an Admin
    await prisma.user.create({
      data: {
        name: 'Admin User',
        phone: '+9000000009',
        passwordHash: await bcrypt.hash('pass123', 10),
        role: Role.ADMIN,
        adminProfile: { create: {} },
      }
    });

    const aRes = await request(app).post('/api/v1/auth/login').send({ phone: '+9000000009', password: 'pass123' });
    adminToken = aRes.body.data.token;
  });

  describe('Booking Lifecycle', () => {
    let createdBookingId: string;

    it('Patient should be able to create a new DOCTOR_VISIT booking', async () => {
      const response = await request(app)
        .post('/api/v1/bookings')
        .set('Authorization', `Bearer ${patientToken}`)
        .send({
          serviceType: ServiceType.DOCTOR_VISIT,
          scheduledAt: new Date(Date.now() + 86400000).toISOString(), // Tomorrow
          startLocationLat: 12.9716,
          startLocationLng: 77.5946,
        })
        .expect(201);

      expect(response.body.status).toBe('success');
      expect(response.body.data.booking.status).toBe(BookingStatus.PENDING);
      expect(Number(response.body.data.booking.amount)).toBe(1200); // from pricing.ts tariffs
      createdBookingId = response.body.data.booking.id;
    });

    it('Staff should not be able to accept an UNPAID booking', async () => {
      const response = await request(app)
        .post(`/api/v1/bookings/${createdBookingId}/accept`)
        .set('Authorization', `Bearer ${staffToken}`)
        .expect(400);

      expect(response.body.message).toMatch(/Payment has not been completed/i);
    });

    it('Admin artificially sets booking to PAID to simulate Razorpay success', async () => {
      await prisma.serviceBooking.update({
        where: { id: createdBookingId },
        data: { isPaid: true, paymentStatus: 'PAID' }
      });
    });

    it('Staff should be able to accept the PAID booking', async () => {
      const response = await request(app)
        .post(`/api/v1/bookings/${createdBookingId}/accept`)
        .set('Authorization', `Bearer ${staffToken}`)
        .expect(200);

      expect(response.body.data.booking.status).toBe(BookingStatus.ACCEPTED);
      expect(response.body.data.booking.staffId).toBe(staffProfileId);
    });

    it('Staff should be able to mark booking as COMPLETED, triggering wallet payout', async () => {
      const response = await request(app)
        .post(`/api/v1/bookings/${createdBookingId}/status`)
        .set('Authorization', `Bearer ${staffToken}`)
        .send({ status: BookingStatus.COMPLETED })
        .expect(200);

      expect(response.body.data.booking.status).toBe(BookingStatus.COMPLETED);

      // Verify wallet transaction
      const staffProfile = await prisma.staffProfile.findUnique({ where: { id: staffProfileId } });
      // 80% of 1200 is 960
      expect(Number(staffProfile?.walletBalance)).toBe(960);
    });

    it('Patient cannot accept bookings (RBAC verification)', async () => {
      const response = await request(app)
        .post(`/api/v1/bookings/${createdBookingId}/accept`)
        .set('Authorization', `Bearer ${patientToken}`)
        .expect(403);

      expect(response.body.message).toMatch(/permission/i);
    });
  });
});
