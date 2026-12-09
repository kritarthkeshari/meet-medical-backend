/**
 * Seeds landing-page content for every speciality.
 *
 * The app screens used to ship hardcoded copy; these values reproduce that
 * content so a freshly wired page looks complete rather than empty, and gives
 * ops a starting point to edit in the admin panel.
 *
 * Idempotent and non-destructive: a speciality that already has content is left
 * alone unless --force is passed.
 *
 *   npx tsx scripts/seed-speciality-pages.ts [--force]
 */
import prisma from '../src/utils/prisma';

const force = process.argv.includes('--force');

/** The generic copy the app shipped, used for any speciality without a bespoke entry. */
const BASE = {
  quickActions: [
    { label: 'Verified\nDoctors', icon: 'verified_user' },
    { label: 'Experienced\nDoctors', icon: 'psychology' },
    { label: 'Nursing\nVisit', icon: 'medical_services' },
    { label: 'Digital\nPrescription', icon: 'receipt_long' },
  ],
  benefits: [
    'Get expert consultation in the comfort of your home',
    'Avoid long waiting times and crowded clinics',
    'Early diagnosis and effective treatment',
    'Suitable for all age groups',
    'Follow-up and continuity of care',
  ],
  whatsIncluded: [
    { title: 'Detailed health assessment', icon: 'favorite_border' },
    { title: 'Diagnosis and treatment', icon: 'medical_services' },
    { title: 'Prescription with digital copy', icon: 'receipt_long' },
    { title: 'Health advice and lifestyle guidance', icon: 'lightbulb_outline' },
    { title: 'Follow-up recommendations', icon: 'calendar_today_outlined' },
  ],
  whyChooseUs: [
    { title: 'Verified\nDoctors', icon: 'verified_user' },
    { title: 'Experienced\nNurses', icon: 'medical_services' },
    { title: 'Same-day\nvisit', icon: 'flash_on' },
    { title: 'Digital\nPrescription', icon: 'receipt_long' },
  ],
  howItWorks: [
    { step: '1', title: 'Book Request' },
    { step: '2', title: 'Doctor Found' },
    { step: '3', title: 'Booking Confirmed' },
    { step: '4', title: 'Doctor Visits Home' },
  ],
  faqs: [
    {
      q: 'How do home visits work?',
      a: 'You select your time and pay online. A doctor is assigned and visits your residence to carry out the assessment, diagnosis and prescription.',
    },
    { q: 'Is my medical data secure?', a: 'Yes. Everything logged by a visiting doctor is stored securely and encrypted under strict compliance policies.' },
    { q: 'How do I get my prescription?', a: 'A digital copy is issued in the app right after your consultation, and stays in your records.' },
  ],
  testimonials: [
    { stars: 5, comment: 'The doctor arrived on time, was extremely thorough, and prescribed effective treatment. Loved this home consult service!', author: 'Priya Sharma', location: 'Bangalore' },
    { stars: 5, comment: 'Booking was simple and the doctor was genuinely attentive. Far better than waiting at a clinic.', author: 'Rahul Menon', location: 'Kolkata' },
  ],
};

/** Speciality-specific overrides, keyed by lower-cased name. */
const BY_NAME: Record<string, Partial<typeof BASE> & { tagline?: string; aboutText?: string }> = {
  'general physician': {
    tagline: 'Everyday care, at your doorstep',
    aboutText:
      'General physicians handle the everyday conditions most people face — fever, infections, blood pressure, diabetes and general health concerns — with a full assessment at home.',
    treatments: [
      { name: 'Fever & Infections', icon: 'thermostat' },
      { name: 'BP & Diabetes', icon: 'monitor_heart' },
      { name: 'Cold, Cough & Flu', icon: 'masks' },
      { name: 'Stomach Problems', icon: 'fastfood_outlined' },
      { name: 'Thyroid', icon: 'bubble_chart' },
      { name: 'General Weakness', icon: 'healing' },
    ] as any,
  },
  'general medicine': {
    tagline: 'Comprehensive internal medicine care',
    aboutText:
      'Internal medicine covers the diagnosis and long-term management of adult illnesses, including chronic conditions that need ongoing review.',
    treatments: [
      { name: 'Chronic Illness', icon: 'monitor_heart' },
      { name: 'Fever & Infections', icon: 'thermostat' },
      { name: 'Diabetes Care', icon: 'bubble_chart' },
      { name: 'Hypertension', icon: 'favorite_border' },
    ] as any,
  },
  cardiology: {
    tagline: 'Heart care without the hospital trip',
    aboutText:
      'Our cardiologists assess and manage heart conditions at home, from blood pressure and rhythm problems to post-treatment follow-up.',
    treatments: [
      { name: 'Hypertension', icon: 'monitor_heart' },
      { name: 'Arrhythmia', icon: 'favorite_border' },
      { name: 'Chest Pain', icon: 'healing' },
      { name: 'Cholesterol', icon: 'bubble_chart' },
    ] as any,
  },
  cardiologist: {
    tagline: 'Specialist heart care at home',
    aboutText:
      'Consult an experienced cardiologist at home for heart-related symptoms, ongoing management and second opinions.',
    treatments: [
      { name: 'Hypertension', icon: 'monitor_heart' },
      { name: 'Heart Failure', icon: 'favorite_border' },
      { name: 'Palpitations', icon: 'healing' },
      { name: 'Cholesterol', icon: 'bubble_chart' },
    ] as any,
  },
  dermatologist: {
    tagline: 'Skin and hair care, privately at home',
    aboutText:
      'Dermatologists diagnose and treat skin, hair and nail conditions, with prescriptions and a care plan issued digitally.',
    treatments: [
      { name: 'Acne & Pimples', icon: 'healing' },
      { name: 'Hair Fall', icon: 'psychology' },
      { name: 'Skin Allergy', icon: 'masks' },
      { name: 'Fungal Infection', icon: 'science' },
      { name: 'Pigmentation', icon: 'bubble_chart' },
    ] as any,
  },
  pediatrician: {
    tagline: 'Gentle care for your child, at home',
    aboutText:
      'Paediatricians look after infants, children and adolescents — from routine growth checks and vaccination advice to fever and infection care.',
    treatments: [
      { name: 'Fever & Cold', icon: 'thermostat' },
      { name: 'Vaccination Advice', icon: 'vaccines' },
      { name: 'Growth & Nutrition', icon: 'health_and_safety' },
      { name: 'Stomach Issues', icon: 'fastfood_outlined' },
    ] as any,
  },
  gynecologist: {
    tagline: "Women's health, with privacy and comfort",
    aboutText:
      "Gynaecologists provide consultation on women's health concerns, cycle and hormonal issues, pregnancy care and routine screening.",
    treatments: [
      { name: 'Irregular Periods', icon: 'calendar_today_outlined' },
      { name: 'Pregnancy Care', icon: 'health_and_safety' },
      { name: 'PCOS / PCOD', icon: 'bubble_chart' },
      { name: 'Infections', icon: 'science' },
    ] as any,
  },
};

const DEFAULT_TREATMENTS = [
  { name: 'Fever & Infections', icon: 'thermostat' },
  { name: 'BP & Diabetes', icon: 'monitor_heart' },
  { name: 'Cold, Cough & Flu', icon: 'masks' },
  { name: 'General Weakness', icon: 'healing' },
];

async function main() {
  const specialities = await prisma.speciality.findMany();
  console.log(`Found ${specialities.length} specialities. force=${force}\n`);

  let seeded = 0;
  let skipped = 0;

  for (const s of specialities) {
    const alreadyAuthored = Boolean(s.aboutText || s.treatments || s.faqs);
    if (alreadyAuthored && !force) {
      console.log(`  skip   ${s.name} (already has content)`);
      skipped++;
      continue;
    }

    const custom = BY_NAME[s.name.trim().toLowerCase()] ?? {};

    await prisma.speciality.update({
      where: { id: s.id },
      data: {
        tagline: custom.tagline ?? `Consult an experienced ${s.name.toLowerCase()} from home`,
        aboutText:
          custom.aboutText ??
          `Book a verified ${s.name.toLowerCase()} for a consultation at home, with a full assessment and a digital prescription.`,
        quickActions: (custom.quickActions ?? BASE.quickActions) as any,
        treatments: (custom.treatments ?? DEFAULT_TREATMENTS) as any,
        benefits: (custom.benefits ?? BASE.benefits) as any,
        whatsIncluded: (custom.whatsIncluded ?? BASE.whatsIncluded) as any,
        whyChooseUs: (custom.whyChooseUs ?? BASE.whyChooseUs) as any,
        howItWorks: (custom.howItWorks ?? BASE.howItWorks) as any,
        faqs: (custom.faqs ?? BASE.faqs) as any,
        testimonials: (custom.testimonials ?? BASE.testimonials) as any,
      },
    });

    console.log(`  seeded ${s.name}${BY_NAME[s.name.trim().toLowerCase()] ? ' (bespoke)' : ' (generic)'}`);
    seeded++;
  }

  console.log(`\nSeeded ${seeded}, skipped ${skipped}.`);
  if (skipped > 0 && !force) console.log('Re-run with --force to overwrite existing content.');
}

main()
  .catch((e) => {
    console.error('FAILED:', e.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
    process.exit(process.exitCode ?? 0);
  });
