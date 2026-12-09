/**
 * Seeds the accounts needed to exercise the apps end to end: one admin, a set
 * of patients for the user app, and one provider of each staff type so a
 * booking has somebody to dispatch to.
 *
 * Idempotent — matched on phone, which is the unique login identifier — so it
 * can be re-run without creating duplicates or resetting anyone's data.
 *
 * Passwords are hashed with bcrypt at the same cost factor `auth.service.ts`
 * uses, so these accounts log in through the normal endpoints rather than
 * needing a special path.
 */
import { PrismaClient, Role, StaffType, UserStatus } from '@prisma/client';
import bcrypt from 'bcryptjs';

const prisma = new PrismaClient();

/// Shared across every seeded patient and provider. Development only — these
/// are meant to be obvious, not secret.
const PASSWORD = 'Docnity@123';

/// The admin gets its own credentials because they are the ones people type by
/// hand. Kept here so re-running this seed does not quietly reset them.
const ADMIN_PASSWORD = 'admin123';

interface SeedPatient {
  name: string;
  phone: string;
  email: string;
  gender?: string;
  age?: number;
}

const ADMIN = {
  name: 'Super Admin',
  phone: '9876543210',
  // Lowercase deliberately: `AuthService.login` lowercases the identifier
  // before matching on email, so a stored capital would never match.
  email: 'admin@docnity.com',
};

const PATIENTS: SeedPatient[] = [
  { name: 'Rahul Sharma', phone: '9000000001', email: 'rahul@example.com', gender: 'MALE', age: 34 },
  { name: 'Priya Nair', phone: '9000000002', email: 'priya@example.com', gender: 'FEMALE', age: 29 },
  { name: 'Imran Qureshi', phone: '9000000003', email: 'imran@example.com', gender: 'MALE', age: 41 },
  { name: 'Anita Desai', phone: '9000000004', email: 'anita@example.com', gender: 'FEMALE', age: 56 },
  { name: 'Vikram Reddy', phone: '9000000005', email: 'vikram@example.com', gender: 'MALE', age: 47 },
];

const STAFF: { name: string; phone: string; email: string; staffType: StaffType }[] = [
  { name: 'Dr. Meera Iyer', phone: '9100000001', email: 'meera.doctor@docnity.in', staffType: StaffType.DOCTOR },
  { name: 'Sunita Verma', phone: '9100000002', email: 'sunita.nurse@docnity.in', staffType: StaffType.NURSE },
  { name: 'Arjun Menon', phone: '9100000003', email: 'arjun.physio@docnity.in', staffType: StaffType.PHYSIOTHERAPIST },
  { name: 'Lakshmi Rao', phone: '9100000004', email: 'lakshmi.caretaker@docnity.in', staffType: StaffType.CARETAKER },
];

/// Central Bengaluru, so seeded providers fall inside the seeded service radius
/// and actually appear as "nearby" in the provider app.
const BASE_LAT = 12.9716;
const BASE_LNG = 77.5946;

async function upsertUser(params: {
  name: string;
  phone: string;
  email: string;
  role: Role;
  passwordHash: string;
}) {
  const existing = await prisma.user.findUnique({ where: { phone: params.phone } });
  if (existing) {
    // Refresh the credentials so a forgotten password or a changed sign-in
    // address never blocks development. Everything else on the account —
    // including any data attached to it — is left exactly as it is.
    const updated = await prisma.user.update({
      where: { id: existing.id },
      data: {
        email: params.email,
        passwordHash: params.passwordHash,
        status: UserStatus.ACTIVE,
      },
    });
    return { user: updated, created: false };
  }

  const user = await prisma.user.create({
    data: {
      name: params.name,
      phone: params.phone,
      email: params.email,
      role: params.role,
      status: UserStatus.ACTIVE,
      passwordHash: params.passwordHash,
    },
  });
  return { user, created: true };
}

async function main() {
  const passwordHash = await bcrypt.hash(PASSWORD, 10);
  let created = 0;
  let updated = 0;

  // ── Admin ─────────────────────────────────────────────────────────────────
  const adminPasswordHash = await bcrypt.hash(ADMIN_PASSWORD, 10);
  const admin = await upsertUser({
    ...ADMIN,
    role: Role.ADMIN,
    passwordHash: adminPasswordHash,
  });
  admin.created ? created++ : updated++;
  await prisma.adminProfile.upsert({
    where: { userId: admin.user.id },
    create: { userId: admin.user.id },
    update: {},
  });
  console.log(`  admin    ${ADMIN.email}  /  ${ADMIN.phone}  ${ADMIN.name}`);

  // ── Patients ──────────────────────────────────────────────────────────────
  for (const p of PATIENTS) {
    const { user, created: isNew } = await upsertUser({
      name: p.name,
      phone: p.phone,
      email: p.email,
      role: Role.PATIENT,
      passwordHash,
    });
    isNew ? created++ : updated++;

    await prisma.patientProfile.upsert({
      where: { userId: user.id },
      // The model stores a date of birth, not an age; derive one so the app
      // has something to display and to compute an age from.
      create: {
        userId: user.id,
        gender: p.gender,
        dob: p.age ? new Date(new Date().getFullYear() - p.age, 0, 15) : undefined,
      },
      update: {},
    });

    // A wallet the app can read without a null check on first login.
    await prisma.patientWallet.upsert({
      where: { userId: user.id },
      create: { userId: user.id },
      update: {},
    });

    console.log(`  patient  ${p.phone}  ${p.name}`);
  }

  // ── Providers ─────────────────────────────────────────────────────────────
  for (const [i, s] of STAFF.entries()) {
    const { user, created: isNew } = await upsertUser({
      name: s.name,
      phone: s.phone,
      email: s.email,
      role: Role.STAFF,
      passwordHash,
    });
    isNew ? created++ : updated++;

    await prisma.staffProfile.upsert({
      where: { userId: user.id },
      create: {
        userId: user.id,
        staffType: s.staffType,
        // Approved outright: a PENDING provider cannot accept work, and the
        // point of these accounts is to have somebody to dispatch to.
        verificationStatus: 'APPROVED',
        isOnline: true,
        // Spread a few hundred metres apart so distance sorting has something
        // to sort.
        latitude: BASE_LAT + i * 0.004,
        longitude: BASE_LNG + i * 0.004,
        serviceRadiusKm: 15,
      },
      update: { verificationStatus: 'APPROVED', isOnline: true },
    });

    console.log(`  ${s.staffType.toLowerCase().padEnd(8)} ${s.phone}  ${s.name}`);
  }

  console.log(`\n  ${created} created, ${updated} refreshed. Password for all: ${PASSWORD}`);
}

main()
  .catch((e) => {
    console.error('User seed failed:', e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
