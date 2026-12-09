import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

async function main() {
  console.log('Seeding Lab Categories and Tests...');

  // 1. Categories
  const catFullBody = await prisma.labCategory.create({
    data: {
      section: 'FULL_BODY_CHECKUP',
      name: 'Full Body Checkups',
      bgColor: '#E3F2FD',
      order: 1,
      isActive: true,
    }
  });

  const catHeart = await prisma.labCategory.create({
    data: {
      section: 'BROWSE_BY_ORGAN',
      name: 'Heart',
      bgColor: '#FFEBEE',
      order: 1,
      isActive: true,
    }
  });

  const catThyroid = await prisma.labCategory.create({
    data: {
      section: 'BROWSE_BY_ORGAN',
      name: 'Thyroid',
      bgColor: '#F3E5F5',
      order: 2,
      isActive: true,
    }
  });

  const catDiabetes = await prisma.labCategory.create({
    data: {
      section: 'BY_HEALTH_CONCERN',
      name: 'Diabetes',
      bgColor: '#E8F5E9',
      order: 1,
      isActive: true,
    }
  });

  // 2. Tests
  await prisma.labTest.create({
    data: {
      categoryId: catFullBody.id,
      name: 'Basic Full Body Checkup',
      about: 'A comprehensive checkup covering essential parameters.',
      parametersCount: 66,
      price: 788,
      originalPrice: 1399,
      discountLabel: '44% OFF',
      fasting: 'Fasting Required',
      reportTime: 'Report in 24Hrs',
      gender: 'Both',
      ageGroup: '18+ yrs',
      sampleType: 'Blood',
      isAtHome: true,
      rating: 4.8,
      tags: ['fever', 'thyroid', 'diabetes', 'kidney', 'liver', 'full body', 'checkup', 'package'],
      isActive: true,
      isFeatured: true,
      pricingTiers: [{ patients: 1, price: 788, originalPrice: 1399, discountLabel: '44% OFF' }],
    }
  });

  await prisma.labTest.create({
    data: {
      categoryId: catFullBody.id,
      name: 'Comprehensive Checkup',
      about: 'Advanced full body screening covering 72 parameters.',
      parametersCount: 72,
      price: 1499,
      originalPrice: 2999,
      discountLabel: '50% OFF',
      fasting: 'Fasting Required',
      reportTime: 'Report in 24Hrs',
      gender: 'Both',
      ageGroup: '18+ yrs',
      sampleType: 'Blood & Urine',
      isAtHome: true,
      rating: 4.9,
      tags: ['full body', 'package', 'checkup', 'advanced'],
      isActive: true,
      isFeatured: true,
      pricingTiers: [{ patients: 1, price: 1499, originalPrice: 2999, discountLabel: '50% OFF' }],
    }
  });

  await prisma.labTest.create({
    data: {
      categoryId: catHeart.id,
      name: 'Lipid Profile',
      about: 'Measures cholesterol, triglycerides, HDL, LDL.',
      parametersCount: 8,
      price: 1106,
      originalPrice: 3686,
      discountLabel: '70% OFF',
      fasting: 'Fasting Required',
      reportTime: 'Report in 4Hrs',
      gender: 'Both',
      ageGroup: 'All ages',
      sampleType: 'Blood',
      isAtHome: true,
      rating: 4.7,
      tags: ['heart', 'cholesterol', 'lipid', 'cardiac'],
      isActive: true,
      isFeatured: false,
    }
  });

  await prisma.labTest.create({
    data: {
      categoryId: catThyroid.id,
      name: 'Thyroid Profile (T3, T4, TSH)',
      about: 'Evaluates thyroid gland function and hormone levels.',
      parametersCount: 3,
      price: 349,
      originalPrice: 699,
      discountLabel: '50% OFF',
      fasting: 'Fasting Not Required',
      reportTime: 'Report in 6Hrs',
      gender: 'Both',
      ageGroup: 'All ages',
      sampleType: 'Blood',
      isAtHome: true,
      rating: 4.8,
      tags: ['thyroid', 't3', 't4', 'tsh', 'hormone'],
      isActive: true,
      isFeatured: false,
    }
  });

  await prisma.labTest.create({
    data: {
      categoryId: catDiabetes.id,
      name: 'HbA1c (Glycated Haemoglobin)',
      about: 'Measures average blood sugar levels over the past 3 months.',
      parametersCount: 1,
      price: 299,
      originalPrice: 599,
      discountLabel: '50% OFF',
      fasting: 'Fasting Not Required',
      reportTime: 'Report in 4Hrs',
      gender: 'Both',
      ageGroup: 'All ages',
      sampleType: 'Blood',
      isAtHome: true,
      rating: 4.6,
      tags: ['diabetes', 'hba1c', 'sugar', 'blood'],
      isActive: true,
      isFeatured: false,
    }
  });

  console.log('Successfully seeded Lab Categories and Tests!');
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
