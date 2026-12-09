import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

const services = [
  {
    title: 'Doctor\nConsultation',
    image: 'assets/all_service/cat_doctor.png',
    color: '#00A99D',
    bg: '#E0F2F1',
    order: 1
  },
  {
    title: 'Video\nConsultation',
    image: 'assets/all_service/cat_video.png',
    color: '#0288D1',
    bg: '#E1F5FE',
    order: 2
  },
  {
    title: 'Nursing\nCare',
    image: 'assets/all_service/cat_nursing.png',
    color: '#E91E63',
    bg: '#FCE4EC',
    order: 3
  },
  {
    title: 'Lab Tests',
    image: 'assets/all_service/cat_lab.png',
    color: '#2196F3',
    bg: '#E3F2FD',
    order: 4
  },
  {
    title: 'Medicines\nDelivery',
    image: 'assets/all_service/cat_medicine.png',
    color: '#4CAF50',
    bg: '#E8F5E9',
    order: 5
  },
  {
    title: 'Caretaker\nServices',
    image: 'assets/all_service/cat_caretaker.png',
    color: '#FF9800',
    bg: '#FFF3E0',
    order: 6
  },
  {
    title: 'Physiotherapy',
    image: 'assets/all_service/cat_physio.png',
    color: '#9C27B0',
    bg: '#F3E5F5',
    order: 7
  },
  {
    title: 'Ambulance\nService',
    image: 'assets/all_service/cat_ambulance.png',
    color: '#D32F2F',
    bg: '#FFEBEE',
    order: 8
  },
  {
    title: 'Equipment\nRental',
    image: 'assets/all_service/cat_equipment.png',
    color: '#795548',
    bg: '#EFEBE9',
    order: 9
  },
];

async function main() {
  console.log('Seeding AppServiceCategories...');
  
  for (const s of services) {
    const existing = await prisma.appServiceCategory.findFirst({
      where: { title: s.title }
    });
    
    if (!existing) {
      await prisma.appServiceCategory.create({
        data: s
      });
      console.log(`Created: ${s.title}`);
    } else {
      console.log(`Skipped existing: ${s.title}`);
    }
  }
  
  console.log('Seeding complete.');
}

main()
  .catch(e => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
