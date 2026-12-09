/**
 * Seeds the lab-test catalogue: the four home-page sections, the categories
 * inside them, and the tests those categories contain.
 *
 * The section values matter more than they look. `lab_tests_screen.dart` groups
 * the home page by them:
 *
 *   BY_HEALTH_CONCERN + FULL_BODY_CHECKUP  ->  "Health Concerns" row
 *   BROWSE_BY_ORGAN                        ->  "Browse by Organ" row
 *   BY_PATIENT_PROFILE                     ->  "By Patient Profile" row
 *
 * and `lab_test_repository.dart` splits the listings by
 * `section == 'FULL_BODY_CHECKUP' || isFeatured` into checkups, everything else
 * into individual tests. A category in the wrong section does not error — its
 * row simply comes up empty on the home page — so every one below is placed
 * against that grouping deliberately.
 *
 * `pricingTiers` and `includedTests` follow the keys the app parses
 * (`{patients, price, originalPrice, discountLabel}` and
 * `{title, description, subtests}`), checked against `lab_test_models.dart`.
 *
 * Idempotent: categories are matched on section+name, tests on name.
 */
import { LabSection, PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

interface SeedCategory {
  section: LabSection;
  name: string;
  bgColor: string;
  iconUrl: string;
  order: number;
}

const CATEGORIES: SeedCategory[] = [
  // Full body checkups — the row the app shows first.
  { section: LabSection.FULL_BODY_CHECKUP, name: 'Full Body Checkups', bgColor: '#E3F2FD', iconUrl: 'https://cdn-icons-png.flaticon.com/512/2966/2966486.png', order: 1 },

  // Health concerns.
  { section: LabSection.BY_HEALTH_CONCERN, name: 'Diabetes', bgColor: '#E8F5E9', iconUrl: 'https://cdn-icons-png.flaticon.com/512/2913/2913465.png', order: 2 },
  { section: LabSection.BY_HEALTH_CONCERN, name: 'Thyroid', bgColor: '#F3E5F5', iconUrl: 'https://cdn-icons-png.flaticon.com/512/3departure/thyroid.png', order: 3 },
  { section: LabSection.BY_HEALTH_CONCERN, name: 'Vitamin Deficiency', bgColor: '#FFF3E0', iconUrl: 'https://cdn-icons-png.flaticon.com/512/2913/2913466.png', order: 4 },
  { section: LabSection.BY_HEALTH_CONCERN, name: 'Fever & Infection', bgColor: '#FFEBEE', iconUrl: 'https://cdn-icons-png.flaticon.com/512/2966/2966327.png', order: 5 },
  { section: LabSection.BY_HEALTH_CONCERN, name: 'Allergy', bgColor: '#E0F7FA', iconUrl: 'https://cdn-icons-png.flaticon.com/512/2913/2913467.png', order: 6 },

  // Organs.
  { section: LabSection.BROWSE_BY_ORGAN, name: 'Heart', bgColor: '#FFEBEE', iconUrl: 'https://cdn-icons-png.flaticon.com/512/2966/2966327.png', order: 7 },
  { section: LabSection.BROWSE_BY_ORGAN, name: 'Liver', bgColor: '#FFF8E1', iconUrl: 'https://cdn-icons-png.flaticon.com/512/2913/2913468.png', order: 8 },
  { section: LabSection.BROWSE_BY_ORGAN, name: 'Kidney', bgColor: '#E8EAF6', iconUrl: 'https://cdn-icons-png.flaticon.com/512/2913/2913469.png', order: 9 },
  { section: LabSection.BROWSE_BY_ORGAN, name: 'Bone & Joint', bgColor: '#EFEBE9', iconUrl: 'https://cdn-icons-png.flaticon.com/512/2966/2966486.png', order: 10 },
  { section: LabSection.BROWSE_BY_ORGAN, name: 'Lungs', bgColor: '#E1F5FE', iconUrl: 'https://cdn-icons-png.flaticon.com/512/2913/2913470.png', order: 11 },

  // Patient profile.
  { section: LabSection.BY_PATIENT_PROFILE, name: 'Women', bgColor: '#FCE4EC', iconUrl: 'https://cdn-icons-png.flaticon.com/512/2922/2922561.png', order: 12 },
  { section: LabSection.BY_PATIENT_PROFILE, name: 'Men', bgColor: '#E3F2FD', iconUrl: 'https://cdn-icons-png.flaticon.com/512/2922/2922506.png', order: 13 },
  { section: LabSection.BY_PATIENT_PROFILE, name: 'Senior Citizens', bgColor: '#F1F8E9', iconUrl: 'https://cdn-icons-png.flaticon.com/512/2922/2922522.png', order: 14 },
  { section: LabSection.BY_PATIENT_PROFILE, name: 'Children', bgColor: '#FFF3E0', iconUrl: 'https://cdn-icons-png.flaticon.com/512/2913/2913464.png', order: 15 },
];

interface SeedTest {
  category: string;
  name: string;
  about: string;
  parametersCount: number;
  price: number;
  originalPrice: number;
  fasting: string;
  reportTime: string;
  gender: string;
  ageGroup: string;
  sampleType: string;
  bookings: string;
  tags: string[];
  isFeatured?: boolean;
  includedTests: { title: string; description: string; subtests: string[] }[];
}

const TESTS: SeedTest[] = [
  {
    category: 'Full Body Checkups',
    name: 'Full Body Checkup — Essential',
    about:
      'A broad screen covering the systems that most often show early trouble: blood counts, sugar, cholesterol, liver, kidney and thyroid. Suitable as a yearly baseline for an adult with no specific complaint.',
    parametersCount: 62, price: 999, originalPrice: 2600,
    fasting: '10-12 hrs fasting', reportTime: 'Report in 17 hours', gender: 'Both', ageGroup: '18-60 yrs', sampleType: 'Blood',
    bookings: '12,000+ bookings', tags: ['Popular', 'Yearly'], isFeatured: true,
    includedTests: [
      { title: 'Complete Blood Count (28 Tests)', description: 'Screens for anaemia, infection and clotting problems.', subtests: ['Haemoglobin', 'RBC Count', 'WBC Count', 'Platelet Count', 'Haematocrit', 'MCV, MCH, MCHC'] },
      { title: 'Lipid Profile (8 Tests)', description: 'Cholesterol and triglycerides — the core cardiac risk markers.', subtests: ['Total Cholesterol', 'HDL', 'LDL', 'VLDL', 'Triglycerides', 'TC/HDL Ratio'] },
      { title: 'Liver Function Test (12 Tests)', description: 'How well the liver is processing and filtering.', subtests: ['SGOT (AST)', 'SGPT (ALT)', 'Bilirubin Total', 'Bilirubin Direct', 'Alkaline Phosphatase', 'Total Protein', 'Albumin'] },
      { title: 'Kidney Function Test (8 Tests)', description: 'Filtration and waste clearance.', subtests: ['Urea', 'Creatinine', 'Uric Acid', 'BUN', 'Sodium', 'Potassium', 'Chloride'] },
      { title: 'Thyroid Profile (3 Tests)', description: 'Metabolism and hormone balance.', subtests: ['T3', 'T4', 'TSH'] },
      { title: 'Diabetes Screen (3 Tests)', description: 'Current and three-month average sugar.', subtests: ['Fasting Blood Sugar', 'HbA1c', 'Average Blood Glucose'] },
    ],
  },
  {
    category: 'Full Body Checkups',
    name: 'Full Body Checkup — Advanced',
    about:
      'Everything in the Essential panel plus vitamin levels, iron studies, cardiac markers and a full urine analysis. Worth it if you are over 40, have a family history, or want a fuller picture than a routine annual.',
    parametersCount: 92, price: 1799, originalPrice: 4800,
    fasting: '10-12 hrs fasting', reportTime: 'Report in 24 hours', gender: 'Both', ageGroup: '30-70 yrs', sampleType: 'Blood & Urine',
    bookings: '8,400+ bookings', tags: ['Comprehensive', 'Best Value'], isFeatured: true,
    includedTests: [
      { title: 'Complete Blood Count (28 Tests)', description: 'Full haematology panel.', subtests: ['Haemoglobin', 'RBC Count', 'WBC Count', 'Platelet Count', 'ESR'] },
      { title: 'Vitamin Profile (2 Tests)', description: 'The two deficiencies most often missed.', subtests: ['Vitamin D (25-OH)', 'Vitamin B12'] },
      { title: 'Iron Studies (4 Tests)', description: 'Distinguishes iron-deficiency anaemia from other causes.', subtests: ['Serum Iron', 'TIBC', 'Transferrin Saturation', 'Ferritin'] },
      { title: 'Cardiac Risk Markers (4 Tests)', description: 'Beyond standard cholesterol.', subtests: ['hs-CRP', 'Homocysteine', 'Lipoprotein (a)', 'Apolipoprotein B'] },
      { title: 'Complete Urine Analysis (24 Tests)', description: 'Kidney, urinary tract and metabolic screen.', subtests: ['Colour & Appearance', 'pH', 'Protein', 'Glucose', 'Ketones', 'Microscopy'] },
    ],
  },
  {
    category: 'Diabetes',
    name: 'HbA1c (Glycated Haemoglobin)',
    about:
      'Reflects your average blood sugar over the past two to three months, so a single good or bad day does not skew it. The standard test for monitoring diabetes control.',
    parametersCount: 2, price: 399, originalPrice: 800,
    fasting: 'No fasting', reportTime: 'Report in 12 hours', gender: 'Both', ageGroup: '18+ yrs', sampleType: 'Blood',
    bookings: '9,200+ bookings', tags: ['No fasting', 'Monitoring'],
    includedTests: [{ title: 'HbA1c (2 Tests)', description: 'Three-month average glucose.', subtests: ['HbA1c', 'Estimated Average Glucose'] }],
  },
  {
    category: 'Diabetes',
    name: 'Diabetes Screening Panel',
    about: 'Fasting and post-meal sugar together with HbA1c — enough to tell prediabetes from diabetes rather than guessing from one reading.',
    parametersCount: 5, price: 599, originalPrice: 1400,
    fasting: '10-12 hrs fasting', reportTime: 'Report in 14 hours', gender: 'Both', ageGroup: '25+ yrs', sampleType: 'Blood',
    bookings: '5,100+ bookings', tags: ['Screening'],
    includedTests: [{ title: 'Glucose Studies (5 Tests)', description: 'Fasting, post-meal and long-term average.', subtests: ['Fasting Blood Sugar', 'Post Prandial Blood Sugar', 'HbA1c', 'Estimated Average Glucose', 'Urine Glucose'] }],
  },
  {
    category: 'Thyroid',
    name: 'Thyroid Profile — Total (T3, T4, TSH)',
    about: 'The first-line thyroid test. Explains unexplained weight change, fatigue, hair fall and irregular periods more often than anything else.',
    parametersCount: 3, price: 449, originalPrice: 1000,
    fasting: 'No fasting', reportTime: 'Report in 12 hours', gender: 'Both', ageGroup: '18+ yrs', sampleType: 'Blood',
    bookings: '11,300+ bookings', tags: ['Popular', 'No fasting'],
    includedTests: [{ title: 'Thyroid Profile (3 Tests)', description: 'Thyroid hormones and pituitary signal.', subtests: ['Triiodothyronine (T3)', 'Thyroxine (T4)', 'Thyroid Stimulating Hormone (TSH)'] }],
  },
  {
    category: 'Vitamin Deficiency',
    name: 'Vitamin D (25-OH)',
    about: 'Low vitamin D is common and easily missed — it shows up as tiredness, bone or muscle aches and low mood before anything more obvious.',
    parametersCount: 1, price: 799, originalPrice: 1900,
    fasting: 'No fasting', reportTime: 'Report in 24 hours', gender: 'Both', ageGroup: '18+ yrs', sampleType: 'Blood',
    bookings: '7,800+ bookings', tags: ['No fasting'],
    includedTests: [{ title: 'Vitamin D (1 Test)', description: '25-hydroxy vitamin D level.', subtests: ['Vitamin D Total (25-OH)'] }],
  },
  {
    category: 'Vitamin Deficiency',
    name: 'Vitamin B12',
    about: 'B12 deficiency causes tingling, numbness, tiredness and memory problems, and is especially common on a vegetarian diet.',
    parametersCount: 1, price: 699, originalPrice: 1600,
    fasting: 'No fasting', reportTime: 'Report in 24 hours', gender: 'Both', ageGroup: '18+ yrs', sampleType: 'Blood',
    bookings: '6,400+ bookings', tags: ['No fasting', 'Vegetarian diet'],
    includedTests: [{ title: 'Vitamin B12 (1 Test)', description: 'Serum cyanocobalamin.', subtests: ['Vitamin B12'] }],
  },
  {
    category: 'Fever & Infection',
    name: 'Fever Panel — Basic',
    about: 'For a fever that has lasted more than two days: screens for the common causes at once rather than testing for them one at a time.',
    parametersCount: 34, price: 899, originalPrice: 2200,
    fasting: 'No fasting', reportTime: 'Report in 18 hours', gender: 'Both', ageGroup: '5+ yrs', sampleType: 'Blood',
    bookings: '4,900+ bookings', tags: ['Urgent', 'No fasting'],
    includedTests: [
      { title: 'Complete Blood Count (28 Tests)', description: 'Points towards viral or bacterial.', subtests: ['Haemoglobin', 'WBC Count', 'Platelet Count', 'ESR'] },
      { title: 'Malaria & Dengue (4 Tests)', description: 'The two most common mosquito-borne causes.', subtests: ['Malaria Antigen', 'Malaria Parasite', 'Dengue NS1', 'Dengue IgM/IgG'] },
      { title: 'Typhoid (2 Tests)', description: 'Widal and typhoid antigen.', subtests: ['Widal Test', 'Typhoid IgM'] },
    ],
  },
  {
    category: 'Allergy',
    name: 'Allergy Screening — Basic',
    about:
      'Identifies the common environmental and food triggers behind recurring sneezing, rashes, itching or wheezing, so avoidance is based on evidence rather than guesswork.',
    parametersCount: 12, price: 1899, originalPrice: 4200,
    fasting: 'No fasting', reportTime: 'Report in 48 hours', gender: 'Both', ageGroup: '5+ yrs', sampleType: 'Blood',
    bookings: '1,400+ bookings', tags: ['Allergy', 'No fasting'],
    includedTests: [
      { title: 'Total IgE (1 Test)', description: 'Overall allergic tendency.', subtests: ['Immunoglobulin E (Total)'] },
      { title: 'Food Allergens (6 Tests)', description: 'The most frequently implicated foods.', subtests: ['Milk', 'Egg', 'Wheat', 'Soy', 'Peanut', 'Shellfish'] },
      { title: 'Environmental Allergens (5 Tests)', description: 'Airborne and household triggers.', subtests: ['House Dust Mite', 'Pollen Mix', 'Mould Mix', 'Cat Dander', 'Dog Dander'] },
    ],
  },
  {
    category: 'Lungs',
    name: 'Respiratory Health Panel',
    about:
      'For a persistent cough, breathlessness or wheezing. Screens for infection, inflammation and the allergic causes that most often sit behind long-running chest symptoms.',
    parametersCount: 36, price: 1299, originalPrice: 3100,
    fasting: 'No fasting', reportTime: 'Report in 24 hours', gender: 'Both', ageGroup: '12+ yrs', sampleType: 'Blood',
    bookings: '1,900+ bookings', tags: ['Lungs', 'No fasting'],
    includedTests: [
      { title: 'Complete Blood Count (28 Tests)', description: 'Eosinophils point towards an allergic cause.', subtests: ['Haemoglobin', 'WBC Count', 'Eosinophil Count', 'ESR'] },
      { title: 'Inflammatory Markers (2 Tests)', description: 'Distinguishes active infection from irritation.', subtests: ['CRP', 'Procalcitonin'] },
      { title: 'Allergy Marker (1 Test)', description: 'Raised in asthma and allergic airway disease.', subtests: ['Immunoglobulin E (Total)'] },
      { title: 'Tuberculosis Screen (1 Test)', description: 'For a cough lasting more than three weeks.', subtests: ['Mantoux / IGRA'] },
    ],
  },
  {
    category: 'Heart',
    name: 'Lipid Profile',
    about: 'Cholesterol and triglycerides — the numbers that decide cardiac risk and whether medication is warranted.',
    parametersCount: 8, price: 449, originalPrice: 1100,
    fasting: '10-12 hrs fasting', reportTime: 'Report in 12 hours', gender: 'Both', ageGroup: '20+ yrs', sampleType: 'Blood',
    bookings: '10,100+ bookings', tags: ['Popular', 'Heart'],
    includedTests: [{ title: 'Lipid Profile (8 Tests)', description: 'Full cholesterol breakdown with ratios.', subtests: ['Total Cholesterol', 'HDL Cholesterol', 'LDL Cholesterol', 'VLDL Cholesterol', 'Triglycerides', 'TC/HDL Ratio', 'LDL/HDL Ratio', 'Non-HDL Cholesterol'] }],
  },
  {
    category: 'Liver',
    name: 'Liver Function Test (LFT)',
    about: 'Checks how well the liver is processing waste and producing protein. Advised for jaundice, ongoing alcohol use, or before starting long-term medication.',
    parametersCount: 12, price: 549, originalPrice: 1300,
    fasting: '8-10 hrs fasting', reportTime: 'Report in 14 hours', gender: 'Both', ageGroup: '18+ yrs', sampleType: 'Blood',
    bookings: '6,700+ bookings', tags: ['Liver'],
    includedTests: [{ title: 'Liver Function (12 Tests)', description: 'Enzymes, bilirubin and proteins.', subtests: ['SGOT (AST)', 'SGPT (ALT)', 'GGTP', 'Alkaline Phosphatase', 'Bilirubin Total', 'Bilirubin Direct', 'Bilirubin Indirect', 'Total Protein', 'Albumin', 'Globulin', 'A/G Ratio'] }],
  },
  {
    category: 'Kidney',
    name: 'Kidney Function Test (KFT)',
    about: 'Measures how effectively the kidneys are clearing waste, and the electrolyte balance that depends on them.',
    parametersCount: 8, price: 549, originalPrice: 1300,
    fasting: '8-10 hrs fasting', reportTime: 'Report in 14 hours', gender: 'Both', ageGroup: '18+ yrs', sampleType: 'Blood',
    bookings: '5,600+ bookings', tags: ['Kidney'],
    includedTests: [{ title: 'Kidney Function (8 Tests)', description: 'Waste clearance and electrolytes.', subtests: ['Blood Urea', 'Serum Creatinine', 'Uric Acid', 'BUN', 'Sodium', 'Potassium', 'Chloride', 'eGFR'] }],
  },
  {
    category: 'Bone & Joint',
    name: 'Arthritis Panel',
    about: 'For persistent joint pain, stiffness or swelling — separates inflammatory arthritis from wear-and-tear and gout.',
    parametersCount: 6, price: 1199, originalPrice: 2800,
    fasting: 'No fasting', reportTime: 'Report in 24 hours', gender: 'Both', ageGroup: '25+ yrs', sampleType: 'Blood',
    bookings: '2,300+ bookings', tags: ['Joint pain'],
    includedTests: [{ title: 'Arthritis Markers (6 Tests)', description: 'Inflammation and autoimmune markers.', subtests: ['Rheumatoid Factor (RA)', 'Anti-CCP', 'ESR', 'CRP', 'Uric Acid', 'ANA'] }],
  },
  {
    category: 'Women',
    name: "Women's Health Checkup",
    about: 'Built around what most affects women: thyroid, iron, vitamin D and hormone balance, alongside the standard blood and metabolic screen.',
    parametersCount: 68, price: 1499, originalPrice: 3900,
    fasting: '10-12 hrs fasting', reportTime: 'Report in 24 hours', gender: 'Female', ageGroup: '18-55 yrs', sampleType: 'Blood',
    bookings: '4,200+ bookings', tags: ['Women', 'Comprehensive'], isFeatured: true,
    includedTests: [
      { title: 'Complete Blood Count (28 Tests)', description: 'Anaemia is the most common finding here.', subtests: ['Haemoglobin', 'RBC Count', 'Platelet Count', 'ESR'] },
      { title: 'Thyroid Profile (3 Tests)', description: 'Thyroid disorders are markedly more common in women.', subtests: ['T3', 'T4', 'TSH'] },
      { title: 'Iron Studies (4 Tests)', description: 'Iron stores and binding capacity.', subtests: ['Serum Iron', 'Ferritin', 'TIBC', 'Transferrin Saturation'] },
      { title: 'Vitamin Profile (2 Tests)', description: 'Vitamin D and B12.', subtests: ['Vitamin D (25-OH)', 'Vitamin B12'] },
    ],
  },
  {
    category: 'Men',
    name: "Men's Health Checkup",
    about: 'Focuses on cardiac risk, liver and kidney function, sugar and testosterone — the areas that most often need attention in men over thirty.',
    parametersCount: 70, price: 1499, originalPrice: 3900,
    fasting: '10-12 hrs fasting', reportTime: 'Report in 24 hours', gender: 'Male', ageGroup: '25-65 yrs', sampleType: 'Blood',
    bookings: '3,800+ bookings', tags: ['Men', 'Comprehensive'], isFeatured: true,
    includedTests: [
      { title: 'Lipid Profile (8 Tests)', description: 'Cardiac risk.', subtests: ['Total Cholesterol', 'HDL', 'LDL', 'Triglycerides'] },
      { title: 'Liver Function (12 Tests)', description: 'Liver enzymes and proteins.', subtests: ['SGOT', 'SGPT', 'GGTP', 'Bilirubin Total'] },
      { title: 'Testosterone (1 Test)', description: 'Total serum testosterone.', subtests: ['Testosterone Total'] },
      { title: 'Diabetes Screen (3 Tests)', description: 'Sugar control.', subtests: ['Fasting Blood Sugar', 'HbA1c', 'Average Glucose'] },
    ],
  },
  {
    category: 'Senior Citizens',
    name: 'Senior Citizen Health Checkup',
    about: 'A wider screen for over-sixties, adding bone health, prostate or hormone markers and a cardiac panel to the standard checks.',
    parametersCount: 85, price: 1999, originalPrice: 5200,
    fasting: '10-12 hrs fasting', reportTime: 'Report in 24 hours', gender: 'Both', ageGroup: '60+ yrs', sampleType: 'Blood & Urine',
    bookings: '2,900+ bookings', tags: ['Seniors', 'Comprehensive'], isFeatured: true,
    includedTests: [
      { title: 'Complete Blood Count (28 Tests)', description: 'Baseline haematology.', subtests: ['Haemoglobin', 'WBC Count', 'Platelet Count', 'ESR'] },
      { title: 'Bone Health (4 Tests)', description: 'Osteoporosis risk markers.', subtests: ['Calcium', 'Phosphorus', 'Vitamin D', 'Alkaline Phosphatase'] },
      { title: 'Cardiac Panel (6 Tests)', description: 'Heart risk in later life.', subtests: ['Lipid Profile', 'hs-CRP', 'Homocysteine'] },
      { title: 'Complete Urine Analysis (24 Tests)', description: 'Kidney and urinary screen.', subtests: ['pH', 'Protein', 'Glucose', 'Microscopy'] },
    ],
  },
  {
    category: 'Children',
    name: 'Child Health Checkup',
    about: 'A gentle panel for growing children — blood count, iron, vitamin D and thyroid. Uses a smaller sample volume than the adult equivalent.',
    parametersCount: 40, price: 999, originalPrice: 2400,
    fasting: 'No fasting', reportTime: 'Report in 24 hours', gender: 'Both', ageGroup: '2-16 yrs', sampleType: 'Blood',
    bookings: '1,700+ bookings', tags: ['Children', 'No fasting'],
    includedTests: [
      { title: 'Complete Blood Count (28 Tests)', description: 'Screens for anaemia and infection.', subtests: ['Haemoglobin', 'RBC Count', 'WBC Count', 'Platelet Count'] },
      { title: 'Iron & Vitamin (3 Tests)', description: 'Growth-related deficiencies.', subtests: ['Ferritin', 'Vitamin D', 'Vitamin B12'] },
      { title: 'Thyroid Profile (3 Tests)', description: 'Affects growth and development.', subtests: ['T3', 'T4', 'TSH'] },
    ],
  },
];

/// Multi-patient discounts. Families book together, and the app renders a tier
/// selector from this — an empty array collapses it to a single price.
function pricingTiers(price: number, originalPrice: number) {
  const pct = (p: number, o: number) => `${Math.round(((o - p) / o) * 100)}% off`;
  return [1, 2, 3, 4].map((patients) => {
    // Each extra patient is charged at 85% of the first, rounded to rupees.
    const p = Math.round(price * (1 + (patients - 1) * 0.85));
    const o = Math.round(originalPrice * patients);
    return { patients, price: p, originalPrice: o, discountLabel: pct(p, o) };
  });
}

const HIGHLIGHTS = [
  'NABL certified labs',
  'Free home sample collection',
  'Digital report in the app',
  'Free doctor consultation on report',
];

async function main() {
  // ── Categories ────────────────────────────────────────────────────────────
  const categoryIds = new Map<string, string>();
  for (const c of CATEGORIES) {
    const existing = await prisma.labCategory.findFirst({
      where: { name: c.name, section: c.section },
    });
    const row = existing
      ? await prisma.labCategory.update({
          where: { id: existing.id },
          data: { bgColor: c.bgColor, iconUrl: c.iconUrl, order: c.order, isActive: true },
        })
      : await prisma.labCategory.create({ data: { ...c, isActive: true } });
    categoryIds.set(c.name, row.id);
  }

  const bySection = CATEGORIES.reduce<Record<string, number>>((acc, c) => {
    acc[c.section] = (acc[c.section] ?? 0) + 1;
    return acc;
  }, {});
  console.log('  categories by home-page section:');
  for (const [section, n] of Object.entries(bySection)) {
    console.log(`    ${section.padEnd(20)} ${n}`);
  }

  // ── Tests ─────────────────────────────────────────────────────────────────
  for (const t of TESTS) {
    const discount = Math.round(((t.originalPrice - t.price) / t.originalPrice) * 100);
    const data = {
      categoryId: categoryIds.get(t.category) ?? null,
      name: t.name,
      about: t.about,
      parametersCount: t.parametersCount,
      price: t.price,
      originalPrice: t.originalPrice,
      discountLabel: `${discount}% off`,
      fasting: t.fasting,
      reportTime: t.reportTime,
      gender: t.gender,
      ageGroup: t.ageGroup,
      sampleType: t.sampleType,
      isAtHome: true,
      rating: 4.6,
      bookingsLabel: t.bookings,
      tags: t.tags,
      highlights: HIGHLIGHTS,
      pricingTiers: pricingTiers(t.price, t.originalPrice),
      includedTests: t.includedTests,
      isActive: true,
      isFeatured: t.isFeatured ?? false,
    };

    const existing = await prisma.labTest.findFirst({ where: { name: t.name } });
    if (existing) {
      await prisma.labTest.update({ where: { id: existing.id }, data });
    } else {
      await prisma.labTest.create({ data });
    }
    console.log(
      `  test  ${t.name.padEnd(38)} ${t.category.padEnd(20)} Rs.${String(t.price).padEnd(5)} ${t.parametersCount} params${t.isFeatured ? '  [featured]' : ''}`,
    );
  }

  console.log(`\n  ${CATEGORIES.length} categories, ${TESTS.length} tests.`);
}

main()
  .catch((e) => {
    console.error('Lab seed failed:', e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
