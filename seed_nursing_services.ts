import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

const nursingServices = [
  // Quick Care
  {
    name: 'Post-Surgery Care',
    type: 'QUICK',
    description: 'Specialized care for patients recovering from surgery.',
    basePrice: 1500,
    iconUrl: 'https://cdn-icons-png.flaticon.com/512/3209/3209930.png',
    aboutText: 'Our Post-Surgery Care service provides professional, in-home nursing support to help patients recover comfortably after a surgical procedure. From wound dressing to medication management, our certified nurses ensure a safe recovery environment.',
    bulletPoints: ['Wound cleaning & dressing', 'Infection monitoring', 'Medication administration', 'Mobility assistance'],
    badges: ['Certified Nurses', 'Hygienic', '24/7 Support'],
    whoIsItFor: ['Post-operative patients', 'Individuals recovering from orthopedic surgery', 'Patients needing daily dressing changes'],
    serviceDetails: { 'Duration': 'Per Visit / Hourly', 'Equipment': 'Provided by Nurse (Basic)', 'Availability': '24/7' },
    faqs: [
      { q: 'Is the nurse certified?', a: 'Yes, all our nurses are registered and have prior ICU or post-op experience.' },
      { q: 'Do you provide the medications?', a: 'No, medications must be prescribed by your doctor and purchased separately.' }
    ],
    trustAndGuidelines: [
      { icon: 'verified', title: 'Verified Nurses', subtitle: '100% ID & credentials checked' },
      { icon: 'admin_panel_settings_outlined', title: 'Background Verified', subtitle: 'Police record verified' },
      { icon: 'schedule', title: 'Flexible Shifts', subtitle: 'Up to 15-20 mins' },
      { icon: 'support_agent', title: '24/7 Support', subtitle: '8 AM - 10 PM Everyday' },
      { icon: 'description_outlined', title: 'Prescription', subtitle: 'Doctor prescription required' },
      { icon: 'health_and_safety_outlined', title: 'Support Type', subtitle: 'Beyond 20 mins' }
    ],
    benefits: [
      'Quick and hygienic administration at your doorstep',
      'Avoid long waiting times at clinics',
      'Performed by certified and experienced nurses',
      'Safe and sterile equipment used'
    ],
    whatsIncluded: [
      { title: 'Sterile Equipment Usage', icon: 'health_and_safety_outlined' },
      { title: 'Prescription Check', icon: 'fact_check_outlined' },
      { title: 'Post-Injection Care', icon: 'healing_outlined' },
      { title: 'Punctual Arrivals', icon: 'access_time_outlined' }
    ]
  },
  {
    name: 'Wound Care',
    type: 'QUICK',
    description: 'Expert dressing and wound management.',
    basePrice: 800,
    iconUrl: 'https://cdn-icons-png.flaticon.com/512/3855/3855919.png',
    aboutText: 'Proper wound care is critical to prevent infections and ensure rapid healing. Our nurses use sterile techniques to clean and dress wounds, whether from surgery, injury, or chronic conditions like diabetic ulcers.',
    bulletPoints: ['Sterile dressing changes', 'Infection prevention', 'Diabetic ulcer management', 'Suture removal'],
    badges: ['Sterile Techniques', 'Quick Service'],
    whoIsItFor: ['Diabetic patients', 'Post-surgery patients', 'Individuals with burns or injuries'],
    serviceDetails: { 'Duration': '30-45 mins', 'Consumables': 'Billed at MRP if provided by nurse', 'Availability': '8 AM - 8 PM' },
    faqs: [
      { q: 'Will the nurse bring dressing material?', a: 'Basic materials are brought, but specialized dressings need to be provided by the patient.' }
    ],
    trustAndGuidelines: [
      { icon: 'verified', title: 'Verified Nurses', subtitle: '100% ID & credentials checked' },
      { icon: 'admin_panel_settings_outlined', title: 'Background Verified', subtitle: 'Police record verified' },
      { icon: 'schedule', title: 'Flexible Shifts', subtitle: 'Up to 15-20 mins' },
      { icon: 'support_agent', title: '24/7 Support', subtitle: '8 AM - 10 PM Everyday' },
      { icon: 'description_outlined', title: 'Prescription', subtitle: 'Doctor prescription required' },
      { icon: 'health_and_safety_outlined', title: 'Support Type', subtitle: 'Beyond 20 mins' }
    ],
    benefits: [
      'Quick and hygienic administration at your doorstep',
      'Avoid long waiting times at clinics',
      'Performed by certified and experienced nurses',
      'Safe and sterile equipment used'
    ],
    whatsIncluded: [
      { title: 'Sterile Equipment Usage', icon: 'health_and_safety_outlined' },
      { title: 'Prescription Check', icon: 'fact_check_outlined' },
      { title: 'Post-Injection Care', icon: 'healing_outlined' },
      { title: 'Punctual Arrivals', icon: 'access_time_outlined' }
    ]
  },
  {
    name: 'Injection Administration',
    type: 'QUICK',
    description: 'Safe and sterile injection services.',
    basePrice: 500,
    iconUrl: 'https://cdn-icons-png.flaticon.com/512/883/883389.png',
    aboutText: 'Avoid the hassle of visiting a clinic for routine injections. Our qualified nurses visit your home to administer intramuscular, intravenous, or subcutaneous injections safely and painlessly.',
    bulletPoints: ['IM, IV, and SC Injections', 'Painless administration', 'Vitals check before injection'],
    badges: ['Painless', 'Trained Staff', 'Quick Visit'],
    whoIsItFor: ['Patients needing daily antibiotics', 'Vitamin deficiency injections', 'Vaccination administration'],
    serviceDetails: { 'Duration': '15-20 mins', 'Prescription': 'Mandatory', 'Availability': '24/7' },
    faqs: [
      { q: 'Do I need a prescription?', a: 'Yes, a valid doctor\'s prescription is strictly required for any injection.' },
      { q: 'Do you provide the injection vial?', a: 'No, you must procure the medicine from a pharmacy before the nurse arrives.' }
    ],
    trustAndGuidelines: [
      { icon: 'verified', title: 'Verified Nurses', subtitle: '100% ID & credentials checked' },
      { icon: 'admin_panel_settings_outlined', title: 'Background Verified', subtitle: 'Police record verified' },
      { icon: 'schedule', title: 'Flexible Shifts', subtitle: 'Up to 15-20 mins' },
      { icon: 'support_agent', title: '24/7 Support', subtitle: '8 AM - 10 PM Everyday' },
      { icon: 'description_outlined', title: 'Prescription', subtitle: 'Doctor prescription required' },
      { icon: 'health_and_safety_outlined', title: 'Support Type', subtitle: 'Beyond 20 mins' }
    ],
    benefits: [
      'Quick and hygienic administration at your doorstep',
      'Avoid long waiting times at clinics',
      'Performed by certified and experienced nurses',
      'Safe and sterile equipment used'
    ],
    whatsIncluded: [
      { title: 'Sterile Equipment Usage', icon: 'health_and_safety_outlined' },
      { title: 'Prescription Check', icon: 'fact_check_outlined' },
      { title: 'Post-Injection Care', icon: 'healing_outlined' },
      { title: 'Punctual Arrivals', icon: 'access_time_outlined' }
    ]
  },
  {
    name: 'IV Therapy',
    type: 'QUICK',
    description: 'Intravenous fluid and medication administration.',
    basePrice: 1200,
    iconUrl: 'https://cdn-icons-png.flaticon.com/512/3004/3004381.png',
    aboutText: 'Receive essential hydration, antibiotics, or nutritional IV drips in the comfort of your home. Our nurses safely set up the IV line and monitor you throughout the process.',
    bulletPoints: ['Cannula insertion', 'Saline & glucose drips', 'Constant monitoring during infusion'],
    badges: ['Safe Insertion', 'Continuous Monitoring'],
    whoIsItFor: ['Dehydrated patients', 'Dengue/Malaria recovery', 'Patients on long-term IV antibiotics'],
    serviceDetails: { 'Duration': '1-2 Hours', 'Prescription': 'Mandatory', 'Monitoring': 'Continuous' },
    faqs: [
      { q: 'Does the nurse stay during the drip?', a: 'Yes, the nurse will remain present to monitor the flow and watch for any allergic reactions.' }
    ],
    trustAndGuidelines: [
      { icon: 'verified', title: 'Verified Nurses', subtitle: '100% ID & credentials checked' },
      { icon: 'admin_panel_settings_outlined', title: 'Background Verified', subtitle: 'Police record verified' },
      { icon: 'schedule', title: 'Flexible Shifts', subtitle: 'Up to 15-20 mins' },
      { icon: 'support_agent', title: '24/7 Support', subtitle: '8 AM - 10 PM Everyday' },
      { icon: 'description_outlined', title: 'Prescription', subtitle: 'Doctor prescription required' },
      { icon: 'health_and_safety_outlined', title: 'Support Type', subtitle: 'Beyond 20 mins' }
    ],
    benefits: [
      'Quick and hygienic administration at your doorstep',
      'Avoid long waiting times at clinics',
      'Performed by certified and experienced nurses',
      'Safe and sterile equipment used'
    ],
    whatsIncluded: [
      { title: 'Sterile Equipment Usage', icon: 'health_and_safety_outlined' },
      { title: 'Prescription Check', icon: 'fact_check_outlined' },
      { title: 'Post-Injection Care', icon: 'healing_outlined' },
      { title: 'Punctual Arrivals', icon: 'access_time_outlined' }
    ]
  },
  {
    name: 'Vital Signs Monitoring',
    type: 'QUICK',
    description: 'Regular check-ups for blood pressure, sugar, etc.',
    basePrice: 400,
    iconUrl: 'https://cdn-icons-png.flaticon.com/512/2966/2966327.png',
    aboutText: 'Keep track of your health metrics without leaving home. Our nurses will accurately measure and record vital signs, helping you and your doctor monitor your health progress.',
    bulletPoints: ['Blood Pressure check', 'Blood Sugar (GRBS)', 'SpO2 & Pulse', 'Temperature'],
    badges: ['Accurate', 'Instant Results'],
    whoIsItFor: ['Hypertensive patients', 'Diabetic patients', 'General health tracking'],
    serviceDetails: { 'Duration': '15 mins', 'Reports': 'Instant oral/written', 'Equipment': 'Provided by Nurse' },
    faqs: [
      { q: 'Do I need to fast for blood sugar?', a: 'Fasting is required only if your doctor has specifically asked for a Fasting Blood Sugar (FBS) reading.' }
    ],
    trustAndGuidelines: [
      { icon: 'verified', title: 'Verified Nurses', subtitle: '100% ID & credentials checked' },
      { icon: 'admin_panel_settings_outlined', title: 'Background Verified', subtitle: 'Police record verified' },
      { icon: 'schedule', title: 'Flexible Shifts', subtitle: 'Up to 15-20 mins' },
      { icon: 'support_agent', title: '24/7 Support', subtitle: '8 AM - 10 PM Everyday' },
      { icon: 'description_outlined', title: 'Prescription', subtitle: 'Doctor prescription required' },
      { icon: 'health_and_safety_outlined', title: 'Support Type', subtitle: 'Beyond 20 mins' }
    ],
    benefits: [
      'Quick and hygienic administration at your doorstep',
      'Avoid long waiting times at clinics',
      'Performed by certified and experienced nurses',
      'Safe and sterile equipment used'
    ],
    whatsIncluded: [
      { title: 'Sterile Equipment Usage', icon: 'health_and_safety_outlined' },
      { title: 'Prescription Check', icon: 'fact_check_outlined' },
      { title: 'Post-Injection Care', icon: 'healing_outlined' },
      { title: 'Punctual Arrivals', icon: 'access_time_outlined' }
    ]
  },
  {
    name: 'Catheterization',
    type: 'QUICK',
    description: 'Insertion and care of urinary catheters.',
    basePrice: 1000,
    iconUrl: 'https://cdn-icons-png.flaticon.com/512/3135/3135755.png',
    aboutText: 'Professional urinary catheter insertion, removal, or care at home. This procedure is performed with strict sterile protocols to prevent urinary tract infections.',
    bulletPoints: ['Foley catheter insertion', 'Catheter removal', 'Urobag emptying and hygiene', 'Bladder wash'],
    badges: ['Sterile Protocol', 'Painless Handling'],
    whoIsItFor: ['Bedridden patients', 'Post-surgery patients', 'Patients with urinary retention'],
    serviceDetails: { 'Duration': '30-45 mins', 'Consumables': 'Not included', 'Availability': '24/7' },
    faqs: [
      { q: 'Is the catheter included in the price?', a: 'No, the catheter and urobag must be purchased separately or can be arranged at an additional cost.' }
    ],
    trustAndGuidelines: [
      { icon: 'verified', title: 'Verified Nurses', subtitle: '100% ID & credentials checked' },
      { icon: 'admin_panel_settings_outlined', title: 'Background Verified', subtitle: 'Police record verified' },
      { icon: 'schedule', title: 'Flexible Shifts', subtitle: 'Up to 15-20 mins' },
      { icon: 'support_agent', title: '24/7 Support', subtitle: '8 AM - 10 PM Everyday' },
      { icon: 'description_outlined', title: 'Prescription', subtitle: 'Doctor prescription required' },
      { icon: 'health_and_safety_outlined', title: 'Support Type', subtitle: 'Beyond 20 mins' }
    ],
    benefits: [
      'Quick and hygienic administration at your doorstep',
      'Avoid long waiting times at clinics',
      'Performed by certified and experienced nurses',
      'Safe and sterile equipment used'
    ],
    whatsIncluded: [
      { title: 'Sterile Equipment Usage', icon: 'health_and_safety_outlined' },
      { title: 'Prescription Check', icon: 'fact_check_outlined' },
      { title: 'Post-Injection Care', icon: 'healing_outlined' },
      { title: 'Punctual Arrivals', icon: 'access_time_outlined' }
    ]
  },

  // Long-Term Care
  {
    name: 'Elderly Care',
    type: 'LONG_TERM',
    description: 'Comprehensive care for senior citizens.',
    basePrice: 30000,
    iconUrl: 'https://cdn-icons-png.flaticon.com/512/4814/4814852.png',
    aboutText: 'Our Elderly Care service provides compassionate, round-the-clock support for seniors. We assist with daily living activities, medication management, and mobility, ensuring they live with dignity and comfort.',
    bulletPoints: ['Assistance with bathing & grooming', 'Medication reminders', 'Mobility & fall prevention', 'Companionship'],
    badges: ['Compassionate', 'Background Verified', 'Monthly Plans'],
    whoIsItFor: ['Seniors living alone', 'Elderly with limited mobility', 'Families needing respite care'],
    serviceDetails: { 'Duration': '12/24 Hour Shifts', 'Commitment': 'Min 15 Days', 'Trial': 'Available for 2 days' },
    faqs: [
      { q: 'Can we change the caregiver if they don\'t adjust well?', a: 'Absolutely, we offer free replacements if the caregiver is not a good fit for your family.' }
    ],
    trustAndGuidelines: [
      { icon: 'verified', title: 'Verified Nurses', subtitle: '100% ID & credentials checked' },
      { icon: 'admin_panel_settings_outlined', title: 'Background Verified', subtitle: 'Police record verified' },
      { icon: 'schedule', title: 'Flexible Shifts', subtitle: '12/24 Hour Shifts' },
      { icon: 'support_agent', title: '24/7 Support', subtitle: 'Available Everyday' },
      { icon: 'description_outlined', title: 'Prescription', subtitle: 'No prescription required' },
      { icon: 'health_and_safety_outlined', title: 'Support Type', subtitle: 'Long-term Care' }
    ],
    benefits: [
      'Get expert, compassionate nursing care in the comfort of your home',
      'Avoid hospital stays and long travel for daily care',
      'Continuous health monitoring and early intervention',
      'Highly personalized care routines',
      'Peace of mind for the entire family'
    ],
    whatsIncluded: [
      { title: 'Daily Vitals Tracking', icon: 'monitor_heart_outlined' },
      { title: 'Personal Grooming Assistance', icon: 'clean_hands_outlined' },
      { title: 'Medication Administration', icon: 'medication_outlined' },
      { title: 'Doctor Coordination', icon: 'medical_services_outlined' },
      { title: 'Detailed Care Reports', icon: 'receipt_long_outlined' }
    ]
  },
  {
    name: 'Chronic Illness Care',
    type: 'LONG_TERM',
    description: 'Long-term management of chronic conditions.',
    basePrice: 35000,
    iconUrl: 'https://cdn-icons-png.flaticon.com/512/3048/3048122.png',
    aboutText: 'Managing a chronic illness requires strict routine and monitoring. Our caregivers and nurses are trained to handle patients with conditions like Parkinson\'s, Stroke, or severe Diabetes.',
    bulletPoints: ['Vitals monitoring', 'Strict diet management', 'Physiotherapy assistance', 'Bed sore prevention'],
    badges: ['Specialized Care', 'Trained Attendants'],
    whoIsItFor: ['Stroke survivors', 'Patients with Parkinson\'s', 'Chronic heart or kidney patients'],
    serviceDetails: { 'Duration': '12/24 Hour Shifts', 'Staff Type': 'Nursing Attendant / Nurse', 'Availability': 'Immediate' },
    faqs: [
      { q: 'Are they qualified nurses or attendants?', a: 'Depending on the severity, we can provide either a certified Nurse or a trained Nursing Attendant.' }
    ],
    trustAndGuidelines: [
      { icon: 'verified', title: 'Verified Nurses', subtitle: '100% ID & credentials checked' },
      { icon: 'admin_panel_settings_outlined', title: 'Background Verified', subtitle: 'Police record verified' },
      { icon: 'schedule', title: 'Flexible Shifts', subtitle: '12/24 Hour Shifts' },
      { icon: 'support_agent', title: '24/7 Support', subtitle: 'Available Everyday' },
      { icon: 'description_outlined', title: 'Prescription', subtitle: 'No prescription required' },
      { icon: 'health_and_safety_outlined', title: 'Support Type', subtitle: 'Long-term Care' }
    ],
    benefits: [
      'Get expert, compassionate nursing care in the comfort of your home',
      'Avoid hospital stays and long travel for daily care',
      'Continuous health monitoring and early intervention',
      'Highly personalized care routines',
      'Peace of mind for the entire family'
    ],
    whatsIncluded: [
      { title: 'Daily Vitals Tracking', icon: 'monitor_heart_outlined' },
      { title: 'Personal Grooming Assistance', icon: 'clean_hands_outlined' },
      { title: 'Medication Administration', icon: 'medication_outlined' },
      { title: 'Doctor Coordination', icon: 'medical_services_outlined' },
      { title: 'Detailed Care Reports', icon: 'receipt_long_outlined' }
    ]
  },
  {
    name: 'Palliative Care',
    type: 'LONG_TERM',
    description: 'Comfort care for patients with serious illnesses.',
    basePrice: 40000,
    iconUrl: 'https://cdn-icons-png.flaticon.com/512/3800/3800268.png',
    aboutText: 'Palliative care focuses on providing relief from the symptoms and stress of a serious illness. Our goal is to improve the quality of life for both the patient and the family.',
    bulletPoints: ['Pain management', 'Emotional support', 'Symptom control', 'Coordination with doctors'],
    badges: ['Empathetic', 'Pain Management', 'Holistic Care'],
    whoIsItFor: ['Cancer patients', 'End-of-life care', 'Patients with terminal illnesses'],
    serviceDetails: { 'Duration': '24 Hour Live-in', 'Support': 'Clinical & Emotional', 'Doctor Visits': 'Can be arranged' },
    faqs: [
      { q: 'Does this include doctor visits?', a: 'Doctor visits are charged separately, but our nurses coordinate directly with the consulting physician.' }
    ],
    trustAndGuidelines: [
      { icon: 'verified', title: 'Verified Nurses', subtitle: '100% ID & credentials checked' },
      { icon: 'admin_panel_settings_outlined', title: 'Background Verified', subtitle: 'Police record verified' },
      { icon: 'schedule', title: 'Flexible Shifts', subtitle: '12/24 Hour Shifts' },
      { icon: 'support_agent', title: '24/7 Support', subtitle: 'Available Everyday' },
      { icon: 'description_outlined', title: 'Prescription', subtitle: 'Doctor prescription advised' },
      { icon: 'health_and_safety_outlined', title: 'Support Type', subtitle: 'Long-term Care' }
    ],
    benefits: [
      'Get expert, compassionate nursing care in the comfort of your home',
      'Avoid hospital stays and long travel for daily care',
      'Continuous health monitoring and early intervention',
      'Highly personalized care routines',
      'Peace of mind for the entire family'
    ],
    whatsIncluded: [
      { title: 'Daily Vitals Tracking', icon: 'monitor_heart_outlined' },
      { title: 'Personal Grooming Assistance', icon: 'clean_hands_outlined' },
      { title: 'Medication Administration', icon: 'medication_outlined' },
      { title: 'Doctor Coordination', icon: 'medical_services_outlined' },
      { title: 'Detailed Care Reports', icon: 'receipt_long_outlined' }
    ]
  },
  {
    name: 'Dementia Care',
    type: 'LONG_TERM',
    description: 'Specialized support for patients with dementia.',
    basePrice: 45000,
    iconUrl: 'https://cdn-icons-png.flaticon.com/512/4300/4300059.png',
    aboutText: 'Caring for a loved one with Alzheimer’s or dementia is challenging. Our specialized caregivers are trained to handle behavioral changes, memory issues, and ensure a safe environment.',
    bulletPoints: ['Memory exercises', 'Wandering prevention', 'Handling mood swings', 'Safe feeding'],
    badges: ['Dementia Trained', 'Patience & Care'],
    whoIsItFor: ['Alzheimer’s patients', 'Patients with cognitive decline', 'Seniors with memory loss'],
    serviceDetails: { 'Duration': '12/24 Hour Shifts', 'Training': 'Specialized Dementia Care', 'Trial': 'Available' },
    faqs: [
      { q: 'How do caregivers handle aggressive behavior?', a: 'Our caregivers are trained in de-escalation techniques and patience to handle mood swings calmly.' }
    ],
    trustAndGuidelines: [
      { icon: 'verified', title: 'Verified Nurses', subtitle: '100% ID & credentials checked' },
      { icon: 'admin_panel_settings_outlined', title: 'Background Verified', subtitle: 'Police record verified' },
      { icon: 'schedule', title: 'Flexible Shifts', subtitle: '12/24 Hour Shifts' },
      { icon: 'support_agent', title: '24/7 Support', subtitle: 'Available Everyday' },
      { icon: 'description_outlined', title: 'Prescription', subtitle: 'Doctor prescription advised' },
      { icon: 'health_and_safety_outlined', title: 'Support Type', subtitle: 'Long-term Care' }
    ],
    benefits: [
      'Get expert, compassionate nursing care in the comfort of your home',
      'Avoid hospital stays and long travel for daily care',
      'Continuous health monitoring and early intervention',
      'Highly personalized care routines',
      'Peace of mind for the entire family'
    ],
    whatsIncluded: [
      { title: 'Daily Vitals Tracking', icon: 'monitor_heart_outlined' },
      { title: 'Personal Grooming Assistance', icon: 'clean_hands_outlined' },
      { title: 'Medication Administration', icon: 'medication_outlined' },
      { title: 'Doctor Coordination', icon: 'medical_services_outlined' },
      { title: 'Detailed Care Reports', icon: 'receipt_long_outlined' }
    ]
  },
];

async function main() {
  console.log('Seeding NursingServices...');
  
  for (const s of nursingServices) {
    const existing = await prisma.nursingService.findFirst({
      where: { name: s.name }
    });
    
    if (!existing) {
      await prisma.nursingService.create({
        data: s
      });
      console.log(`Created: ${s.name}`);
    } else {
      await prisma.nursingService.update({
        where: { id: existing.id },
        data: s
      });
      console.log(`Updated existing: ${s.name}`);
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
