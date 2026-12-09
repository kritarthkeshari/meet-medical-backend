/**
 * Seeds specialities, symptoms and doctors — the three that only make sense
 * together, because a doctor is looked up by speciality and matched to a
 * patient by symptom.
 *
 * The speciality landing-page JSON follows the keys the Flutter app actually
 * reads (see `speciality_page_model.dart`): `quickActions` uses `label`,
 * `treatments` uses `name`, `whatsIncluded` and `whyChooseUs` use `title`,
 * `howItWorks` uses `{ step, title }` and `faqs` use `{ q, a }`. Getting a key
 * wrong here does not error — the field simply renders empty — so they are
 * matched to the model rather than guessed.
 *
 * Idempotent: specialities and symptoms are matched on their unique `name`,
 * doctors on the phone of the user behind them.
 */
import { PrismaClient, Role, StaffType, UserStatus } from '@prisma/client';
import bcrypt from 'bcryptjs';

const prisma = new PrismaClient();

const PASSWORD = 'Docnity@123';
const BASE_LAT = 12.9716;
const BASE_LNG = 77.5946;

// ─── Specialities ────────────────────────────────────────────────────────────

interface SeedSpeciality {
  name: string;
  description: string;
  tagline: string;
  aboutText: string;
  iconUrl: string;
  treatments: { name: string; icon: string }[];
  benefits: string[];
  faqs: { q: string; a: string }[];
}

const SPECIALITIES: SeedSpeciality[] = [
  {
    name: 'General Physician',
    description: 'Everyday illnesses, fever, infections and routine checks.',
    tagline: 'Your first call for anything that suddenly feels wrong',
    aboutText:
      'A general physician is the right starting point for most health concerns. They diagnose common illnesses, manage ongoing conditions like blood pressure and diabetes, and know when something needs a specialist. Booking one at home means no waiting room and no travelling while unwell.',
    iconUrl: 'https://cdn-icons-png.flaticon.com/512/3departure/general.png',
    treatments: [
      { name: 'Fever & flu', icon: 'thermostat' },
      { name: 'Cough & cold', icon: 'sick' },
      { name: 'Stomach infection', icon: 'local_hospital' },
      { name: 'Blood pressure review', icon: 'monitor_heart' },
      { name: 'Diabetes follow-up', icon: 'bloodtype' },
    ],
    benefits: [
      'Seen at home, usually the same day',
      'Prescription issued digitally after the visit',
      'Referred onward only when it is genuinely needed',
      'Follow-up call included at no extra cost',
    ],
    faqs: [
      { q: 'Can the doctor prescribe medicines?', a: 'Yes. A digital prescription is issued after the consultation and can be used at any pharmacy.' },
      { q: 'What if I need a test?', a: 'Sample collection can be booked from the same app, usually for the next morning.' },
      { q: 'How long is a visit?', a: 'Typically 20 to 30 minutes, longer for a first consultation.' },
    ],
  },
  {
    name: 'Cardiologist',
    description: 'Heart health, blood pressure and cardiac follow-up.',
    tagline: 'Specialist heart care without the hospital trip',
    aboutText:
      'Cardiologists diagnose and manage conditions of the heart and blood vessels — from high blood pressure and chest pain to post-procedure follow-up. A home consultation suits patients who should not be exerting themselves, and lets the doctor see the environment the patient actually lives in.',
    iconUrl: 'https://cdn-icons-png.flaticon.com/512/2966/2966327.png',
    treatments: [
      { name: 'Chest pain assessment', icon: 'favorite' },
      { name: 'Hypertension management', icon: 'monitor_heart' },
      { name: 'Post-angioplasty review', icon: 'healing' },
      { name: 'ECG interpretation', icon: 'timeline' },
      { name: 'Cholesterol management', icon: 'water_drop' },
    ],
    benefits: [
      'Reviewed by a cardiologist without exerting the patient',
      'ECG and vitals taken during the visit',
      'Medication adjusted against your actual readings',
      'Reports added to your record for the next review',
    ],
    faqs: [
      { q: 'Is chest pain an emergency?', a: 'Chest pain with breathlessness, sweating or pain spreading to the arm or jaw needs emergency care immediately — call an ambulance rather than booking a visit.' },
      { q: 'Can an ECG be done at home?', a: 'Yes, a portable ECG is carried on cardiology home visits.' },
    ],
  },
  {
    name: 'Dermatologist',
    description: 'Skin, hair and nail conditions.',
    tagline: 'Clear answers about your skin, at home',
    aboutText:
      'Dermatologists treat conditions of the skin, hair and nails — acne, eczema, fungal infections, hair loss and rashes that have not settled on their own. Good lighting and a close look are most of the diagnosis, both of which work perfectly well at home.',
    iconUrl: 'https://cdn-icons-png.flaticon.com/512/3departure/derma.png',
    treatments: [
      { name: 'Acne treatment', icon: 'face' },
      { name: 'Eczema & dermatitis', icon: 'healing' },
      { name: 'Fungal infection', icon: 'coronavirus' },
      { name: 'Hair fall assessment', icon: 'content_cut' },
      { name: 'Allergy rash', icon: 'rash' },
    ],
    benefits: [
      'Examined in natural light rather than under a clinic lamp',
      'Treatment plan you can start the same day',
      'Photographs kept so progress is measurable',
      'Products recommended by ingredient, not brand',
    ],
    faqs: [
      { q: 'Will I need a biopsy?', a: 'Rarely. If a lesion needs one, the dermatologist will arrange it at a clinic and explain why.' },
      { q: 'How soon will I see a difference?', a: 'Most skin treatments need three to six weeks before the change is obvious.' },
    ],
  },
  {
    name: 'Paediatrician',
    description: 'Child health, growth and vaccination.',
    tagline: 'A calmer check-up, in your child’s own home',
    aboutText:
      'Paediatricians care for children from birth through adolescence — illnesses, feeding and growth concerns, developmental questions and vaccinations. Children are usually far easier to examine at home than in an unfamiliar clinic, and parents get time to ask everything they meant to.',
    iconUrl: 'https://cdn-icons-png.flaticon.com/512/2913/2913464.png',
    treatments: [
      { name: 'Fever in children', icon: 'thermostat' },
      { name: 'Growth & nutrition', icon: 'child_care' },
      { name: 'Vaccination schedule', icon: 'vaccines' },
      { name: 'Cough & wheezing', icon: 'air' },
      { name: 'Newborn check', icon: 'baby_changing_station' },
    ],
    benefits: [
      'No waiting room full of other unwell children',
      'The doctor sees how the child actually behaves at home',
      'Vaccination record kept up to date in the app',
      'Parents get unhurried time to ask questions',
    ],
    faqs: [
      { q: 'Can vaccinations be given at home?', a: 'Most routine vaccines can. The cold chain is maintained in a carrier and the batch number is recorded.' },
      { q: 'When is a fever urgent?', a: 'Under three months, any fever needs same-day medical attention. Above that, a fever with drowsiness, a rash or breathing difficulty does.' },
    ],
  },
  {
    name: 'Orthopaedic',
    description: 'Bones, joints, injuries and mobility.',
    tagline: 'Getting you moving again',
    aboutText:
      'Orthopaedic doctors treat problems of bones, joints, muscles and ligaments — back and knee pain, sports injuries, arthritis and recovery after a fracture or joint replacement. A home visit is often easier for exactly the patients who find travelling painful.',
    iconUrl: 'https://cdn-icons-png.flaticon.com/512/2966/2966486.png',
    treatments: [
      { name: 'Knee & joint pain', icon: 'accessibility' },
      { name: 'Back pain', icon: 'airline_seat_recline_normal' },
      { name: 'Fracture follow-up', icon: 'healing' },
      { name: 'Arthritis management', icon: 'elderly' },
      { name: 'Sports injury', icon: 'sports_soccer' },
    ],
    benefits: [
      'Assessed without a painful journey to a clinic',
      'Home environment reviewed for fall risks',
      'Physiotherapy arranged from the same visit',
      'Mobility aids recommended and delivered',
    ],
    faqs: [
      { q: 'Can an X-ray be arranged?', a: 'Yes. The doctor will order it and it can be done at a partner centre or, for some cases, with a portable unit.' },
      { q: 'Do I need surgery?', a: 'Most orthopaedic problems are managed without it. The doctor will say plainly if surgery is the better option.' },
    ],
  },
  {
    name: 'Gynaecologist',
    description: "Women's health, pregnancy and reproductive care.",
    tagline: 'Private, unhurried care on your terms',
    aboutText:
      "Gynaecologists provide care across women's health — menstrual problems, pregnancy and postnatal support, menopause, infections and contraception. A home consultation offers privacy and time that a busy clinic often cannot.",
    iconUrl: 'https://cdn-icons-png.flaticon.com/512/3departure/gynae.png',
    treatments: [
      { name: 'Menstrual problems', icon: 'calendar_month' },
      { name: 'Pregnancy check-up', icon: 'pregnant_woman' },
      { name: 'PCOS management', icon: 'monitor_heart' },
      { name: 'Menopause care', icon: 'spa' },
      { name: 'Contraception advice', icon: 'medication' },
    ],
    benefits: [
      'Complete privacy at home',
      'Female doctors available on request',
      'Unhurried consultation with time for questions',
      'Tests and scans arranged from the same visit',
    ],
    faqs: [
      { q: 'Can I ask for a female doctor?', a: 'Yes. Select the preference when booking and only female gynaecologists will be offered.' },
      { q: 'Can scans be done at home?', a: 'A portable ultrasound is available for routine antenatal scans in some areas; the app will say at booking.' },
    ],
  },
];

// ─── Symptoms ────────────────────────────────────────────────────────────────
//
// Mapped to the specialities they should route to. This is what the symptom
// checker uses to decide which doctors to offer.

const SYMPTOMS: { name: string; description: string; icon: string; specialities: string[] }[] = [
  { name: 'Fever', description: 'Raised temperature, chills or shivering', icon: 'thermostat', specialities: ['General Physician', 'Paediatrician'] },
  { name: 'Cough', description: 'Dry or productive cough', icon: 'sick', specialities: ['General Physician', 'Paediatrician'] },
  { name: 'Headache', description: 'Persistent or severe head pain', icon: 'psychology', specialities: ['General Physician'] },
  { name: 'Chest Pain', description: 'Tightness, pressure or pain in the chest', icon: 'favorite', specialities: ['Cardiologist', 'General Physician'] },
  { name: 'Breathlessness', description: 'Shortness of breath at rest or on exertion', icon: 'air', specialities: ['Cardiologist', 'General Physician'] },
  { name: 'High Blood Pressure', description: 'Readings consistently above normal', icon: 'monitor_heart', specialities: ['Cardiologist', 'General Physician'] },
  { name: 'Stomach Pain', description: 'Abdominal pain, cramps or bloating', icon: 'local_dining', specialities: ['General Physician'] },
  { name: 'Vomiting', description: 'Nausea or repeated vomiting', icon: 'sick', specialities: ['General Physician', 'Paediatrician'] },
  { name: 'Skin Rash', description: 'Redness, itching or unexplained rash', icon: 'healing', specialities: ['Dermatologist'] },
  { name: 'Acne', description: 'Persistent pimples or breakouts', icon: 'face', specialities: ['Dermatologist'] },
  { name: 'Hair Fall', description: 'Excessive or patchy hair loss', icon: 'content_cut', specialities: ['Dermatologist'] },
  { name: 'Joint Pain', description: 'Pain or stiffness in knees, hips or shoulders', icon: 'accessibility', specialities: ['Orthopaedic'] },
  { name: 'Back Pain', description: 'Lower or upper back pain', icon: 'airline_seat_recline_normal', specialities: ['Orthopaedic'] },
  { name: 'Injury or Fracture', description: 'Recent fall, sprain or suspected fracture', icon: 'personal_injury', specialities: ['Orthopaedic'] },
  { name: 'Irregular Periods', description: 'Missed, heavy or painful periods', icon: 'calendar_month', specialities: ['Gynaecologist'] },
  { name: 'Pregnancy Care', description: 'Antenatal check-up or pregnancy concern', icon: 'pregnant_woman', specialities: ['Gynaecologist'] },
  { name: 'Child Not Feeding', description: 'Poor feeding, weight loss or lethargy in a child', icon: 'child_care', specialities: ['Paediatrician'] },
  { name: 'Fatigue', description: 'Persistent tiredness or weakness', icon: 'bedtime', specialities: ['General Physician'] },
];

// ─── Doctors ─────────────────────────────────────────────────────────────────

const DOCTORS: {
  name: string;
  phone: string;
  email: string;
  speciality: string;
  experienceYears: number;
  consultationFee: number;
  languages: string[];
  qualifications: string[];
  clinicName: string;
  regNo: string;
  gender: string;
}[] = [
  { name: 'Dr. Meera Iyer', phone: '9100000001', email: 'meera.doctor@docnity.in', speciality: 'General Physician', experienceYears: 12, consultationFee: 700, languages: ['English', 'Hindi', 'Tamil'], qualifications: ['MBBS', 'MD (General Medicine)'], clinicName: 'Docnity Care Clinic', regNo: 'KMC-58211', gender: 'FEMALE' },
  { name: 'Dr. Rajesh Kulkarni', phone: '9100000011', email: 'rajesh.cardio@docnity.in', speciality: 'Cardiologist', experienceYears: 18, consultationFee: 1500, languages: ['English', 'Hindi', 'Marathi'], qualifications: ['MBBS', 'MD', 'DM (Cardiology)'], clinicName: 'Heartline Cardiac Centre', regNo: 'KMC-41190', gender: 'MALE' },
  { name: 'Dr. Sneha Pillai', phone: '9100000012', email: 'sneha.derma@docnity.in', speciality: 'Dermatologist', experienceYears: 9, consultationFee: 900, languages: ['English', 'Malayalam', 'Hindi'], qualifications: ['MBBS', 'MD (Dermatology)'], clinicName: 'SkinWorks', regNo: 'KMC-66430', gender: 'FEMALE' },
  { name: 'Dr. Anil Deshmukh', phone: '9100000013', email: 'anil.paed@docnity.in', speciality: 'Paediatrician', experienceYears: 15, consultationFee: 800, languages: ['English', 'Hindi', 'Kannada'], qualifications: ['MBBS', 'MD (Paediatrics)'], clinicName: 'Little Steps Child Care', regNo: 'KMC-39875', gender: 'MALE' },
  { name: 'Dr. Kavita Menon', phone: '9100000014', email: 'kavita.ortho@docnity.in', speciality: 'Orthopaedic', experienceYears: 14, consultationFee: 1100, languages: ['English', 'Malayalam', 'Hindi'], qualifications: ['MBBS', 'MS (Orthopaedics)'], clinicName: 'MoveWell Ortho', regNo: 'KMC-50922', gender: 'FEMALE' },
  { name: 'Dr. Farah Sheikh', phone: '9100000015', email: 'farah.gynae@docnity.in', speciality: 'Gynaecologist', experienceYears: 16, consultationFee: 1200, languages: ['English', 'Hindi', 'Urdu'], qualifications: ['MBBS', 'MS (Obstetrics & Gynaecology)'], clinicName: 'Aria Women’s Clinic', regNo: 'KMC-47311', gender: 'FEMALE' },
];

/// The generic landing-page blocks every speciality shares. Kept in one place so
/// they stay consistent; the per-speciality copy above is what differs.
function commonPageContent(s: SeedSpeciality) {
  return {
    quickActions: [
      { label: 'Book Home Visit', icon: 'home' },
      { label: 'Video Consult', icon: 'videocam' },
      { label: 'Call Doctor', icon: 'call' },
      { label: 'Ask a Question', icon: 'chat' },
    ],
    whatsIncluded: [
      { title: 'Full consultation', icon: 'stethoscope' },
      { title: 'Digital prescription', icon: 'description' },
      { title: 'Vitals check', icon: 'monitor_heart' },
      { title: 'Free follow-up call', icon: 'call' },
    ],
    whyChooseUs: [
      { title: 'Verified specialists', icon: 'verified' },
      { title: 'Transparent pricing', icon: 'payments' },
      { title: 'On-time arrival', icon: 'schedule' },
      { title: 'Records kept in-app', icon: 'folder_shared' },
    ],
    howItWorks: [
      { step: '1', title: 'Pick your symptom or speciality' },
      { step: '2', title: 'Choose a doctor and a time' },
      { step: '3', title: 'Doctor arrives at your home' },
      { step: '4', title: 'Prescription and follow-up in the app' },
    ],
    testimonials: [
      { stars: 5, comment: `The ${s.name.toLowerCase()} was thorough and did not rush us. Everything was explained properly.`, author: 'Ananya R.', location: 'Bengaluru' },
      { stars: 5, comment: 'Booked in the morning, seen the same afternoon. Prescription was in the app before the doctor left.', author: 'Suresh M.', location: 'Bengaluru' },
      { stars: 4, comment: 'Far easier than taking my mother to a clinic. We will use this again.', author: 'Nikhil D.', location: 'Bengaluru' },
    ],
  };
}

async function main() {
  const passwordHash = await bcrypt.hash(PASSWORD, 10);

  // ── Specialities ──────────────────────────────────────────────────────────
  const specialityIds = new Map<string, string>();
  for (const s of SPECIALITIES) {
    const content = commonPageContent(s);
    const row = await prisma.speciality.upsert({
      where: { name: s.name },
      create: {
        name: s.name,
        description: s.description,
        iconUrl: s.iconUrl,
        tagline: s.tagline,
        aboutText: s.aboutText,
        treatments: s.treatments,
        benefits: s.benefits,
        faqs: s.faqs,
        ...content,
      },
      // Refresh the landing-page copy but do not touch isActive: an admin may
      // have deliberately hidden one.
      update: {
        description: s.description,
        tagline: s.tagline,
        aboutText: s.aboutText,
        treatments: s.treatments,
        benefits: s.benefits,
        faqs: s.faqs,
        ...content,
      },
    });
    specialityIds.set(s.name, row.id);
    console.log(`  speciality  ${s.name}`);
  }

  // ── Symptoms ──────────────────────────────────────────────────────────────
  const symptomIds = new Map<string, string>();
  for (const s of SYMPTOMS) {
    const row = await prisma.symptom.upsert({
      where: { name: s.name },
      create: { name: s.name, description: s.description, iconUrl: s.icon },
      update: { description: s.description, iconUrl: s.icon },
    });
    symptomIds.set(s.name, row.id);
  }
  console.log(`  symptoms    ${SYMPTOMS.length} seeded`);

  // ── Doctors ───────────────────────────────────────────────────────────────
  for (const [i, d] of DOCTORS.entries()) {
    let user = await prisma.user.findUnique({ where: { phone: d.phone } });
    if (!user) {
      user = await prisma.user.create({
        data: {
          name: d.name,
          phone: d.phone,
          email: d.email,
          role: Role.STAFF,
          status: UserStatus.ACTIVE,
          passwordHash,
        },
      });
    } else {
      await prisma.user.update({
        where: { id: user.id },
        data: { passwordHash, status: UserStatus.ACTIVE },
      });
    }

    const staff = await prisma.staffProfile.upsert({
      where: { userId: user.id },
      create: {
        userId: user.id,
        staffType: StaffType.DOCTOR,
        verificationStatus: 'APPROVED',
        isOnline: true,
        gender: d.gender,
        bio: `${d.qualifications.join(', ')} · ${d.experienceYears} years of experience.`,
        latitude: BASE_LAT + i * 0.005,
        longitude: BASE_LNG + i * 0.005,
        serviceRadiusKm: 15,
      },
      update: { verificationStatus: 'APPROVED', isOnline: true, gender: d.gender },
    });

    // Symptoms this doctor should be offered for, from the speciality map.
    const symptomsForSpeciality = SYMPTOMS.filter((s) =>
      s.specialities.includes(d.speciality),
    ).map((s) => ({ id: symptomIds.get(s.name)! }));

    await prisma.doctorProfile.upsert({
      where: { staffProfileId: staff.id },
      create: {
        staffProfileId: staff.id,
        specialityId: specialityIds.get(d.speciality),
        experienceYears: d.experienceYears,
        consultationFee: d.consultationFee,
        languages: d.languages,
        qualifications: d.qualifications,
        medicalCouncilRegNo: d.regNo,
        clinicName: d.clinicName,
        consultationVideo: true,
        consultationHome: true,
        workingHoursStart: '09:00',
        workingHoursEnd: '19:00',
        slotDurationMinutes: 30,
        symptoms: { connect: symptomsForSpeciality },
      },
      update: {
        specialityId: specialityIds.get(d.speciality),
        experienceYears: d.experienceYears,
        consultationFee: d.consultationFee,
        languages: d.languages,
        qualifications: d.qualifications,
        // `set` rather than `connect`, so a re-run corrects the mapping instead
        // of appending to whatever was there before.
        symptoms: { set: symptomsForSpeciality },
      },
    });

    console.log(
      `  doctor      ${d.phone}  ${d.name.padEnd(22)} ${d.speciality.padEnd(18)} ₹${d.consultationFee}  ${symptomsForSpeciality.length} symptoms`,
    );
  }

  console.log(`\n  Password for every seeded doctor: ${PASSWORD}`);
}

main()
  .catch((e) => {
    console.error('Doctor seed failed:', e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
