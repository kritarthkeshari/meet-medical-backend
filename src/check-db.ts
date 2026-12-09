import prisma from './utils/prisma';

async function main() {
  const doctorName = "Dr. Sarah Jenkins 7108";
  
  // Find doctor profile
  const doctor = await prisma.doctorProfile.findFirst({
    where: {
      staffProfile: {
        user: {
          name: { contains: "Sarah Jenkins" }
        }
      }
    },
    include: {
      staffProfile: {
        include: { user: true }
      }
    }
  });

  if (!doctor) {
    console.log("Doctor not found!");
    return;
  }

  console.log("Found Doctor:", {
    id: doctor.id,
    staffProfileId: doctor.staffProfileId,
    name: doctor.staffProfile.user.name,
    isOnline: doctor.staffProfile.isOnline,
    userId: doctor.staffProfile.userId
  });

  // Find all doctor bookings for this doctor ID
  const docBookings = await prisma.doctorBooking.findMany({
    where: {
      doctorId: doctor.id
    },
    include: {
      patient: {
        include: { user: true }
      }
    }
  });

  console.log(`=== BOOKINGS FOR ${doctor.staffProfile.user.name} ===`);
  console.log(docBookings.map(b => ({
    id: b.id,
    patientName: b.patient.user.name,
    patientDetails: b.patientDetails,
    status: b.status,
    isPaid: b.isPaid,
    paymentStatus: b.paymentStatus,
    scheduledAt: b.scheduledAt
  })));
  
  console.log("=== ALL DOCTOR PROFILES IN DB ===");
  const allDocs = await prisma.doctorProfile.findMany({
    include: {
      staffProfile: {
        include: { user: true }
      }
    }
  });
  console.log(allDocs.map(d => ({
    id: d.id,
    staffProfileId: d.staffProfileId,
    name: d.staffProfile.user.name
  })));
}

main().catch(console.error);
