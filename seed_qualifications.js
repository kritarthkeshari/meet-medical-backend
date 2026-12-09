const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

async function main() {
  const doctors = await prisma.doctorProfile.findMany({
    include: { staffProfile: { include: { educations: true } } }
  });

  for (const doc of doctors) {
    const qualifications = [];
    if (doc.staffProfile && doc.staffProfile.educations && doc.staffProfile.educations.length > 0) {
      for (const edu of doc.staffProfile.educations) {
        if (!qualifications.includes(edu.degreeName)) {
          qualifications.push(edu.degreeName);
        }
      }
    } else {
      qualifications.push('MBBS', 'MD');
    }

    await prisma.doctorProfile.update({
      where: { id: doc.id },
      data: { qualifications }
    });
    console.log(`Updated doctor profile ${doc.id} with qualifications: ${qualifications.join(', ')}`);
  }
}

main().catch(e => {
  console.error(e);
  process.exit(1);
}).finally(() => {
  prisma.$disconnect();
});
