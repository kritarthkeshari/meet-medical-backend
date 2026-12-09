/**
 * Seeds physiotherapy and caretaker services, in the same shape as the nursing
 * ones already seeded.
 *
 * They live in the same `NursingService` table — the `type` column is what
 * separates them, and the exact values matter. `get_nursing_services_usecase.dart`
 * filters on an uppercased match, and the screens ask for:
 *
 *   physiotherapy_screen.dart  ->  _getNursingServices('PHYSIOTHERAPY')
 *   caretaker_screen.dart      ->  _getNursingServices('CARETAKER')
 *
 * A service typed anything else does not error — it simply never appears on
 * that screen — so both values below are matched to those calls exactly.
 *
 * Long-running services also get `CarePlan` rows: the long-term booking flow
 * prices a booking from a plan, and a service with none leaves the duration
 * picker empty.
 *
 * Idempotent: services matched on name, plans on service + plan name.
 */
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

interface SeedService {
  name: string;
  type: 'PHYSIOTHERAPY' | 'CARETAKER';
  description: string;
  basePrice: number;
  perDayPrice?: number;
  strikeBasePrice?: number;
  iconUrl: string;
  aboutText: string;
  bulletPoints: string[];
  badges: string[];
  whoIsItFor: string[];
  serviceDetails: Record<string, string>;
  faqs: { q: string; a: string }[];
  benefits: string[];
  whatsIncluded: { title: string; icon: string }[];
  displayOrder: number;
  carePlans?: { name: string; description: string; durationDays: number; price: number; strikePrice: number }[];
}

/// Repeated on every service, exactly as the nursing seed does, so the trust
/// strip renders identically across all home services.
const TRUST = [
  { icon: 'verified', title: 'Verified Professionals', subtitle: '100% ID & credentials checked' },
  { icon: 'admin_panel_settings_outlined', title: 'Background Verified', subtitle: 'Police record verified' },
  { icon: 'schedule', title: 'On-time Arrival', subtitle: 'Tracked live in the app' },
  { icon: 'support_agent', title: '24/7 Support', subtitle: '8 AM - 10 PM everyday' },
  { icon: 'description_outlined', title: 'Session Notes', subtitle: 'Shared after every visit' },
  { icon: 'health_and_safety_outlined', title: 'Hygiene Protocol', subtitle: 'Sanitised equipment' },
];

const SERVICES: SeedService[] = [
  // ── Physiotherapy ─────────────────────────────────────────────────────────
  {
    name: 'Orthopaedic Physiotherapy',
    type: 'PHYSIOTHERAPY',
    description: 'Recovery from joint pain, sprains and orthopaedic surgery.',
    basePrice: 800,
    strikeBasePrice: 1200,
    iconUrl: 'https://cdn-icons-png.flaticon.com/512/2966/2966486.png',
    aboutText:
      'Orthopaedic physiotherapy restores movement and strength after an injury, a joint replacement or long-standing wear. The therapist assesses how you actually move, then builds a programme around it — and reviews it as you improve rather than handing over a fixed sheet of exercises.',
    bulletPoints: ['Post-surgery rehabilitation', 'Joint mobilisation', 'Strengthening programme', 'Pain management techniques'],
    badges: ['Certified Physiotherapists', 'Equipment Provided', 'Home Sessions'],
    whoIsItFor: ['Patients recovering from knee or hip replacement', 'People with chronic back or neck pain', 'Anyone recovering from a fracture or sprain'],
    serviceDetails: { Duration: '45-60 mins per session', Equipment: 'Brought by the therapist', Availability: '7 AM - 8 PM' },
    faqs: [
      { q: 'How many sessions will I need?', a: 'Most orthopaedic cases need eight to twelve sessions. The therapist reassesses every fourth session and tells you honestly if fewer are needed.' },
      { q: 'Do I need equipment at home?', a: 'No. The therapist brings resistance bands, a mat and any small equipment the session needs.' },
      { q: 'Is a doctor referral required?', a: 'Not for general pain and stiffness. Post-surgical rehabilitation should follow your surgeon’s protocol, so bring the discharge summary.' },
    ],
    benefits: [
      'Treated in the space where you actually have to move',
      'Programme adjusted as you progress, not fixed on day one',
      'Avoids painful travel while recovering',
      'Family can watch and learn to assist safely',
    ],
    whatsIncluded: [
      { title: 'Initial Assessment', icon: 'fact_check_outlined' },
      { title: 'Hands-on Therapy', icon: 'healing_outlined' },
      { title: 'Home Exercise Plan', icon: 'fitness_center_outlined' },
      { title: 'Progress Review', icon: 'trending_up' },
    ],
    displayOrder: 1,
  },
  {
    name: 'Neuro Physiotherapy',
    type: 'PHYSIOTHERAPY',
    description: 'Rehabilitation after stroke, paralysis or nerve injury.',
    basePrice: 1000,
    perDayPrice: 900,
    strikeBasePrice: 1500,
    iconUrl: 'https://cdn-icons-png.flaticon.com/512/2913/2913466.png',
    aboutText:
      'Neurological physiotherapy helps rebuild movement, balance and coordination after a stroke, spinal injury or in conditions such as Parkinson’s. Progress is measured in small, steady gains, and treating at home means practising the exact movements the patient needs for daily life.',
    bulletPoints: ['Stroke rehabilitation', 'Gait and balance training', 'Spasticity management', 'Functional independence training'],
    badges: ['Neuro Specialists', 'Long-term Programmes', 'Family Training'],
    whoIsItFor: ['Stroke survivors', 'Patients with Parkinson’s disease', 'People recovering from a spinal cord injury', 'Patients with nerve damage or paralysis'],
    serviceDetails: { Duration: '60 mins per session', Frequency: '3-5 sessions per week', Availability: '7 AM - 8 PM' },
    faqs: [
      { q: 'How soon after a stroke should therapy start?', a: 'As soon as the treating doctor clears it — usually within days. Early rehabilitation makes a measurable difference to recovery.' },
      { q: 'Will the family be taught anything?', a: 'Yes. Carers are shown safe transfer and positioning techniques, which matters as much as the sessions themselves.' },
    ],
    benefits: [
      'Practising movement in the home the patient must navigate',
      'Reduces the risk of falls and secondary complications',
      'Family trained to assist between sessions',
      'Progress tracked against clear functional goals',
    ],
    whatsIncluded: [
      { title: 'Neurological Assessment', icon: 'psychology_outlined' },
      { title: 'Gait Training', icon: 'directions_walk' },
      { title: 'Balance Exercises', icon: 'accessibility_new' },
      { title: 'Carer Guidance', icon: 'family_restroom' },
    ],
    displayOrder: 2,
    carePlans: [
      { name: 'Weekly Programme', description: '3 sessions a week for one week.', durationDays: 7, price: 2700, strikePrice: 3600 },
      { name: 'Monthly Programme', description: '3 sessions a week for four weeks.', durationDays: 30, price: 10200, strikePrice: 14400 },
    ],
  },
  {
    name: 'Post-Surgery Physiotherapy',
    type: 'PHYSIOTHERAPY',
    description: 'Structured recovery after an operation.',
    basePrice: 900,
    strikeBasePrice: 1300,
    iconUrl: 'https://cdn-icons-png.flaticon.com/512/3209/3209930.png',
    aboutText:
      'Recovery after surgery depends as much on moving correctly as on resting. This programme follows your surgeon’s protocol, restoring range of movement safely and catching stiffness or weakness before it sets in.',
    bulletPoints: ['Surgeon-protocol led', 'Scar and swelling management', 'Range-of-motion restoration', 'Safe return to daily activity'],
    badges: ['Protocol Compliant', 'Certified Therapists'],
    whoIsItFor: ['Patients after knee or hip replacement', 'Post-ACL reconstruction', 'After spinal or shoulder surgery'],
    serviceDetails: { Duration: '45 mins per session', 'Starts From': 'Day 2 after discharge', Availability: '7 AM - 8 PM' },
    faqs: [
      { q: 'Will it hurt?', a: 'Some discomfort is expected and normal. Pain that persists after a session is not, and the therapist adjusts the programme if it happens.' },
      { q: 'Do you follow my surgeon’s instructions?', a: 'Yes. Bring the discharge summary and the protocol is followed exactly.' },
    ],
    benefits: [
      'Follows the operating surgeon’s protocol precisely',
      'Reduces stiffness and scar tightening',
      'No painful travel in the early weeks',
      'Written progress notes after every session',
    ],
    whatsIncluded: [
      { title: 'Protocol Review', icon: 'description_outlined' },
      { title: 'Guided Mobilisation', icon: 'healing_outlined' },
      { title: 'Swelling Management', icon: 'ac_unit' },
      { title: 'Progress Notes', icon: 'note_alt_outlined' },
    ],
    displayOrder: 3,
  },
  {
    name: 'Sports Injury Physiotherapy',
    type: 'PHYSIOTHERAPY',
    description: 'Return-to-play rehabilitation for sports injuries.',
    basePrice: 900,
    strikeBasePrice: 1400,
    iconUrl: 'https://cdn-icons-png.flaticon.com/512/2966/2966334.png',
    aboutText:
      'Sports rehabilitation is about returning to the activity safely, not merely being pain-free at rest. Sessions rebuild strength, control and confidence in the movements your sport actually demands.',
    bulletPoints: ['Sprain and strain recovery', 'Sport-specific conditioning', 'Injury-prevention screening', 'Return-to-play testing'],
    badges: ['Sports Certified', 'Performance Focused'],
    whoIsItFor: ['Recreational and competitive athletes', 'People with recurring sprains', 'Anyone returning to sport after a long break'],
    serviceDetails: { Duration: '60 mins per session', Focus: 'Strength and movement control', Availability: '6 AM - 9 PM' },
    faqs: [
      { q: 'When can I play again?', a: 'Only once you pass the return-to-play tests. Going back early is the most common cause of re-injury.' },
    ],
    benefits: [
      'Sport-specific rather than generic exercises',
      'Objective return-to-play criteria, not guesswork',
      'Early sessions fitted around training schedules',
      'Reduces the chance of the same injury recurring',
    ],
    whatsIncluded: [
      { title: 'Movement Screening', icon: 'sports_gymnastics' },
      { title: 'Strength Programme', icon: 'fitness_center_outlined' },
      { title: 'Taping & Support', icon: 'healing_outlined' },
      { title: 'Return-to-Play Test', icon: 'sports_soccer' },
    ],
    displayOrder: 4,
  },

  // ── Caretaker ─────────────────────────────────────────────────────────────
  {
    name: 'Elderly Caretaker',
    type: 'CARETAKER',
    description: 'Daily assistance and companionship for older adults.',
    basePrice: 1200,
    perDayPrice: 1100,
    strikeBasePrice: 1600,
    iconUrl: 'https://cdn-icons-png.flaticon.com/512/2922/2922522.png',
    aboutText:
      'A trained caretaker supports an older adult with the ordinary business of the day — washing, dressing, meals, medication reminders and moving about safely — while providing company. Families use this when someone needs a hand rather than clinical nursing.',
    bulletPoints: ['Bathing and grooming assistance', 'Meal preparation and feeding', 'Medication reminders', 'Mobility and walking support'],
    badges: ['Background Verified', 'Trained Attendants', 'Flexible Shifts'],
    whoIsItFor: ['Older adults living alone', 'Families who work during the day', 'Anyone needing help with daily activities'],
    serviceDetails: { Shift: '12 or 24 hours', 'Minimum Booking': '7 days', Availability: 'Day and night shifts' },
    faqs: [
      { q: 'Is the caretaker medically trained?', a: 'Caretakers are trained in daily care and basic first aid, not clinical procedures. For injections or wound care, book a nurse instead.' },
      { q: 'Can we meet before confirming?', a: 'Yes. A brief introduction call is arranged before the first shift.' },
      { q: 'What if the caretaker is unwell?', a: 'A replacement is arranged the same day at no extra charge.' },
    ],
    benefits: [
      'Familiar routine kept in familiar surroundings',
      'Same caretaker on a booking, so trust builds',
      'Family updated after every shift',
      'Replacement arranged same-day if needed',
    ],
    whatsIncluded: [
      { title: 'Personal Hygiene Help', icon: 'clean_hands_outlined' },
      { title: 'Meal Assistance', icon: 'restaurant_outlined' },
      { title: 'Medication Reminders', icon: 'medication_outlined' },
      { title: 'Companionship', icon: 'favorite_outline' },
    ],
    displayOrder: 5,
    carePlans: [
      { name: '12-Hour Shift · Weekly', description: 'One caretaker, 12 hours a day, for a week.', durationDays: 7, price: 8400, strikePrice: 11200 },
      { name: '24-Hour Shift · Weekly', description: 'Round-the-clock cover for a week.', durationDays: 7, price: 14000, strikePrice: 18900 },
      { name: '12-Hour Shift · Monthly', description: 'One caretaker, 12 hours a day, for a month.', durationDays: 30, price: 33000, strikePrice: 48000 },
      { name: '24-Hour Shift · Monthly', description: 'Round-the-clock cover for a month.', durationDays: 30, price: 55000, strikePrice: 81000 },
    ],
  },
  {
    name: 'Patient Attendant',
    type: 'CARETAKER',
    description: 'Bedside support for a patient recovering at home or in hospital.',
    basePrice: 1100,
    perDayPrice: 1000,
    strikeBasePrice: 1500,
    iconUrl: 'https://cdn-icons-png.flaticon.com/512/3209/3209930.png',
    aboutText:
      'A patient attendant stays with someone who cannot yet manage alone — helping them turn, move to a chair, eat, and get to the bathroom safely, and calling for clinical help when something changes.',
    bulletPoints: ['Bedside assistance', 'Position changes to prevent bedsores', 'Feeding and hydration support', 'Escorting to the bathroom'],
    badges: ['Trained Attendants', 'Hospital or Home', 'Day & Night'],
    whoIsItFor: ['Patients recovering after surgery', 'Bedridden patients', 'Families needing overnight relief'],
    serviceDetails: { Shift: '12 or 24 hours', Location: 'Home or hospital', 'Minimum Booking': '3 days' },
    faqs: [
      { q: 'Can the attendant come to a hospital?', a: 'Yes, provided the hospital permits an outside attendant. Most do.' },
      { q: 'Will they give medicines?', a: 'They can remind and hand over prescribed oral medication. Injections and drips require a nurse.' },
    ],
    benefits: [
      'Family can rest while cover is in place',
      'Trained in safe lifting and transfers',
      'Position changes reduce the risk of bedsores',
      'Escalates promptly when something is wrong',
    ],
    whatsIncluded: [
      { title: 'Bedside Assistance', icon: 'airline_seat_flat_outlined' },
      { title: 'Position Changes', icon: 'autorenew' },
      { title: 'Feeding Support', icon: 'restaurant_outlined' },
      { title: 'Mobility Help', icon: 'accessible_outlined' },
    ],
    displayOrder: 6,
    carePlans: [
      { name: '12-Hour Shift · Weekly', description: 'Daytime or night cover for a week.', durationDays: 7, price: 7700, strikePrice: 10500 },
      { name: '24-Hour Shift · Weekly', description: 'Continuous cover for a week.', durationDays: 7, price: 13300, strikePrice: 17500 },
      { name: '12-Hour Shift · Monthly', description: 'Daytime or night cover for a month.', durationDays: 30, price: 30000, strikePrice: 45000 },
    ],
  },
  {
    name: 'Mother & Baby Care',
    type: 'CARETAKER',
    description: 'Postnatal support for a new mother and newborn.',
    basePrice: 1400,
    perDayPrice: 1300,
    strikeBasePrice: 1900,
    iconUrl: 'https://cdn-icons-png.flaticon.com/512/2913/2913464.png',
    aboutText:
      'The first weeks with a newborn are exhausting. A trained attendant helps with bathing and feeding the baby, supports the mother’s own recovery, and takes enough off her plate that she can rest.',
    bulletPoints: ['Newborn bathing and changing', 'Breastfeeding support', 'Postnatal recovery care', 'Night-time assistance'],
    badges: ['Experienced with Newborns', 'Female Attendants', 'Night Shifts'],
    whoIsItFor: ['New mothers after delivery', 'Mothers recovering from a caesarean', 'Families without support at home'],
    serviceDetails: { Shift: '12 or 24 hours', 'Attendant Gender': 'Female only', 'Minimum Booking': '15 days' },
    faqs: [
      { q: 'Will the attendant be female?', a: 'Always. This service is staffed exclusively by female attendants.' },
      { q: 'Do they help at night?', a: 'Yes. Night cover is the most requested option, so the mother can sleep.' },
    ],
    benefits: [
      'The mother actually gets to rest',
      'Practical, experienced help with a newborn',
      'Supports recovery after a caesarean',
      'Female attendants throughout',
    ],
    whatsIncluded: [
      { title: 'Newborn Care', icon: 'child_friendly_outlined' },
      { title: 'Feeding Support', icon: 'restaurant_outlined' },
      { title: 'Postnatal Care', icon: 'spa_outlined' },
      { title: 'Night Assistance', icon: 'bedtime_outlined' },
    ],
    displayOrder: 7,
    carePlans: [
      { name: '12-Hour · Fortnightly', description: 'Daytime or night support for 15 days.', durationDays: 15, price: 19500, strikePrice: 28500 },
      { name: '24-Hour · Monthly', description: 'Round-the-clock support for a month.', durationDays: 30, price: 58000, strikePrice: 84000 },
    ],
  },
];

async function main() {
  for (const s of SERVICES) {
    const data = {
      name: s.name,
      type: s.type,
      description: s.description,
      basePrice: s.basePrice,
      perDayPrice: s.perDayPrice ?? null,
      strikeBasePrice: s.strikeBasePrice ?? null,
      displayOrder: s.displayOrder,
      iconUrl: s.iconUrl,
      aboutText: s.aboutText,
      bulletPoints: s.bulletPoints,
      badges: s.badges,
      whoIsItFor: s.whoIsItFor,
      serviceDetails: s.serviceDetails,
      faqs: s.faqs,
      trustAndGuidelines: TRUST,
      benefits: s.benefits,
      whatsIncluded: s.whatsIncluded,
      isActive: true,
    };

    const existing = await prisma.nursingService.findFirst({ where: { name: s.name } });
    const service = existing
      ? await prisma.nursingService.update({ where: { id: existing.id }, data })
      : await prisma.nursingService.create({ data });

    // Care plans, for the services booked by duration rather than per visit.
    let planCount = 0;
    for (const plan of s.carePlans ?? []) {
      const existingPlan = await prisma.carePlan.findFirst({
        where: { nursingServiceId: service.id, name: plan.name },
      });
      const planData = {
        nursingServiceId: service.id,
        name: plan.name,
        description: plan.description,
        durationDays: plan.durationDays,
        price: plan.price,
        strikePrice: plan.strikePrice,
        isActive: true,
      };
      if (existingPlan) {
        await prisma.carePlan.update({ where: { id: existingPlan.id }, data: planData });
      } else {
        await prisma.carePlan.create({ data: planData });
      }
      planCount++;
    }

    console.log(
      `  ${s.type.padEnd(14)} ${s.name.padEnd(32)} Rs.${String(s.basePrice).padEnd(5)} ${planCount} plan(s)`,
    );
  }

  const counts = await prisma.nursingService.groupBy({ by: ['type'], _count: { _all: true } });
  console.log('\n  services by type (what the app filters on):');
  for (const c of counts.sort((a, b) => a.type.localeCompare(b.type))) {
    console.log(`    ${c.type.padEnd(16)} ${c._count._all}`);
  }
}

main()
  .catch((e) => {
    console.error('Physio/caretaker seed failed:', e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
