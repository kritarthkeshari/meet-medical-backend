// Test helpers used primarily in E2E tests.

import request from 'supertest';
import bcrypt from 'bcryptjs';
import { Role, StaffType, VerificationStatus, ServiceType, BookingStatus } from '@prisma/client';
import prisma from '../../src/utils/prisma';
import app from '../../src/app';

const DEFAULT_PASSWORD = 'Test@123';

// User Factories 

export async function createTestPatient(overrides: Partial<{
  name: string;
  phone: string;
  email: string;
  password: string;
  status: string;
}> = {}) {
  const passwordHash = await bcrypt.hash(overrides.password || DEFAULT_PASSWORD, 10);
  const user = await prisma.user.create({
    data: {
      name: overrides.name || 'Test Patient',
      phone: overrides.phone || `+91${Date.now().toString().slice(-10)}`,
      email: overrides.email || `patient_${Date.now()}@test.com`,
      passwordHash,
      role: Role.PATIENT,
      status: (overrides.status as any) || 'ACTIVE',
      patientProfile: { create: {} },
    },
    include: { patientProfile: true },
  });
  return { user, patientProfileId: user.patientProfile!.id, password: overrides.password || DEFAULT_PASSWORD };
}

export async function createTestStaff(overrides: Partial<{
  name: string;
  phone: string;
  email: string;
  password: string;
  staffType: StaffType;
  verificationStatus: VerificationStatus;
  isOnline: boolean;
  latitude: number;
  longitude: number;
}> = {}) {
  const passwordHash = await bcrypt.hash(overrides.password || DEFAULT_PASSWORD, 10);
  const user = await prisma.user.create({
    data: {
      name: overrides.name || 'Dr. Test Staff',
      phone: overrides.phone || `+91${Date.now().toString().slice(-10)}`,
      email: overrides.email || `staff_${Date.now()}@test.com`,
      passwordHash,
      role: Role.STAFF,
      status: 'ACTIVE',
      staffProfile: {
        create: {
          staffType: overrides.staffType || StaffType.DOCTOR,
          verificationStatus: overrides.verificationStatus || VerificationStatus.APPROVED,
          isOnline: overrides.isOnline ?? false,
          latitude: overrides.latitude ?? null,
          longitude: overrides.longitude ?? null,
        },
      },
    },
    include: { staffProfile: true },
  });
  return { user, staffProfileId: user.staffProfile!.id, password: overrides.password || DEFAULT_PASSWORD };
}

export async function createTestAdmin(overrides: Partial<{
  name: string;
  phone: string;
  email: string;
  password: string;
}> = {}) {
  const passwordHash = await bcrypt.hash(overrides.password || DEFAULT_PASSWORD, 10);
  const user = await prisma.user.create({
    data: {
      name: overrides.name || 'Admin User',
      phone: overrides.phone || `+91${Date.now().toString().slice(-10)}`,
      email: overrides.email || `admin_${Date.now()}@test.com`,
      passwordHash,
      role: Role.ADMIN,
      status: 'ACTIVE',
      adminProfile: { create: {} },
    },
    include: { adminProfile: true },
  });
  return { user, password: overrides.password || DEFAULT_PASSWORD };
}

export async function createTestVendor(overrides: Partial<{
  name: string;
  phone: string;
  email: string;
  password: string;
  companyName: string;
  businessType: string;
  approvalStatus: VerificationStatus;
}> = {}) {
  const passwordHash = await bcrypt.hash(overrides.password || DEFAULT_PASSWORD, 10);
  const user = await prisma.user.create({
    data: {
      name: overrides.name || 'Test Vendor',
      phone: overrides.phone || `+91${Date.now().toString().slice(-10)}`,
      email: overrides.email || `vendor_${Date.now()}@test.com`,
      passwordHash,
      role: Role.VENDOR,
      status: 'ACTIVE',
      vendorProfile: {
        create: {
          companyName: overrides.companyName || 'Test Pharmacy Pvt. Ltd.',
          businessType: overrides.businessType || 'PHARMACY',
          approvalStatus: overrides.approvalStatus || VerificationStatus.APPROVED,
        },
      },
    },
    include: { vendorProfile: true },
  });
  return { user, vendorProfileId: user.vendorProfile!.id, password: overrides.password || DEFAULT_PASSWORD };
}

// Auth Helper 

export async function getAuthToken(phone: string, password: string = DEFAULT_PASSWORD): Promise<string> {
  const res = await request(app)
    .post('/api/v1/auth/login')
    .send({ phone, password });

  if (res.status !== 200) {
    throw new Error(`Login failed for ${phone}: ${JSON.stringify(res.body)}`);
  }

  return res.body.data.token;
}

// Seeding Helpers 

export async function seedBooking(patientProfileId: string, overrides: Partial<{
  serviceType: ServiceType;
  status: BookingStatus;
  scheduledAt: Date;
  startLocationLat: number;
  startLocationLng: number;
  amount: number;
  isPaid: boolean;
  staffId: string;
}> = {}) {
  return prisma.serviceBooking.create({
    data: {
      patientId: patientProfileId,
      serviceType: overrides.serviceType || ServiceType.DOCTOR_VISIT,
      status: overrides.status || BookingStatus.PENDING,
      scheduledAt: overrides.scheduledAt || new Date(Date.now() + 86400000),
      startLocationLat: overrides.startLocationLat || 12.9716,
      startLocationLng: overrides.startLocationLng || 77.5946,
      amount: overrides.amount || 1200,
      isPaid: overrides.isPaid || false,
      staffId: overrides.staffId || null,
    },
  });
}

export async function seedPharmacyOrder(patientProfileId: string, overrides: Partial<{
  vendorId: string;
  items: any[];
  totalAmount: number;
  deliveryAddress: string;
  status: BookingStatus;
}> = {}) {
  return prisma.pharmacyOrder.create({
    data: {
      patientId: patientProfileId,
      items: JSON.stringify(overrides.items || [{ name: 'Paracetamol', qty: 2 }]),
      totalAmount: overrides.totalAmount || 250,
      deliveryAddress: overrides.deliveryAddress || '123 Test Street, Bangalore',
      status: overrides.status || BookingStatus.PENDING,
      vendorId: overrides.vendorId || null,
    },
  });
}

export async function seedEquipmentRental(patientProfileId: string, vendorProfileId: string, overrides: Partial<{
  equipmentName: string;
  dailyRate: number;
  rentalStartDate: Date;
  rentalEndDate: Date | null;
  totalAmount: number | null;
  status: BookingStatus;
  deliveryAddress: string;
}> = {}) {
  return prisma.equipmentRental.create({
    data: {
      patientId: patientProfileId,
      vendorId: vendorProfileId,
      equipmentName: overrides.equipmentName || 'Wheelchair',
      dailyRate: overrides.dailyRate || 100,
      rentalStartDate: overrides.rentalStartDate || new Date(),
      rentalEndDate: overrides.rentalEndDate ?? null,
      totalAmount: overrides.totalAmount ?? null,
      status: overrides.status || BookingStatus.PENDING,
      deliveryAddress: overrides.deliveryAddress || '456 Test Ave, Bangalore',
    },
  });
}

export async function seedLabBooking(patientProfileId: string, overrides: Partial<{
  vendorId: string;
  testPackage: string;
  scheduledAt: Date;
  amount: number;
  sampleCollectionAddress: string;
  status: BookingStatus;
}> = {}) {
  return prisma.labTestBooking.create({
    data: {
      patientId: patientProfileId,
      testPackage: overrides.testPackage || 'Complete Blood Count (CBC)',
      scheduledAt: overrides.scheduledAt || new Date(Date.now() + 86400000),
      amount: overrides.amount || 500,
      sampleCollectionAddress: overrides.sampleCollectionAddress || '789 Lab Lane, Bangalore',
      status: overrides.status || BookingStatus.PENDING,
      vendorId: overrides.vendorId || null,
    },
  });
}

export async function seedSubscription(patientProfileId: string, overrides: Partial<{
  planName: string;
  isActive: boolean;
  autoRenew: boolean;
  startDate: Date;
  endDate: Date;
}> = {}) {
  const now = new Date();
  const thirtyDaysLater = new Date();
  thirtyDaysLater.setDate(thirtyDaysLater.getDate() + 30);

  return prisma.subscription.create({
    data: {
      patientId: patientProfileId,
      planName: overrides.planName || 'DOCNITY Prime',
      isActive: overrides.isActive ?? true,
      autoRenew: overrides.autoRenew ?? true,
      startDate: overrides.startDate || now,
      endDate: overrides.endDate || thirtyDaysLater,
    },
  });
}

// Cleanup 

export async function cleanupDB() {
  const tableNames = await prisma.$queryRaw<
    Array<{ tablename: string }>
  >`SELECT tablename FROM pg_tables WHERE schemaname='public'`;

  const tables = tableNames
    .map(({ tablename }) => tablename)
    .filter((name) => name !== '_prisma_migrations')
    .map((name) => `"public"."${name}"`)
    .join(', ');

  if (tables.length > 0) {
    await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${tables} CASCADE;`);
  }
}
