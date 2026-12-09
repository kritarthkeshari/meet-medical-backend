import { z } from 'zod';

export const SLIDER_PLACEMENTS = ['HOME', 'ALL_SERVICES', 'NURSING', 'DOCTOR_HOME', 'DOCTOR_VIDEO', 'CARETAKER', 'PHYSIOTHERAPY', 'LAB_TESTS', 'LAB_TESTS_PROMOS', 'PHARMACY'] as const;
export const SLIDER_SCREENS = ['ALL_SERVICES', 'NURSING', 'QUICK_CARE', 'LONG_TERM', 'DOCTOR_HOME', 'DOCTOR_VIDEO', 'CARETAKER', 'PHYSIOTHERAPY', 'LAB_TESTS', 'PHARMACY'] as const;
export type SliderPlacement = typeof SLIDER_PLACEMENTS[number];
const color = z.string().regex(/^#[0-9a-f]{6}$/i, 'Use a six-digit hex color');
export const sliderSlideSchema = z.object({
  id: z.string().trim().min(1).max(100),
  isActive: z.boolean(),
  title: z.string().trim().min(1).max(100),
  description: z.string().trim().max(240),
  image: z.string().trim().max(2000),
  tag: z.string().trim().max(32),
  buttonLabel: z.string().trim().max(32),
  action: z.enum(['NONE', 'SCREEN', 'SERVICE', 'LAB_SEARCH', 'URL']),
  target: z.string().trim().max(2000),
  backgroundStart: color,
  backgroundEnd: color,
  textColor: color,
}).strict().superRefine((slide, ctx) => {
  if (slide.action !== 'NONE' && !slide.buttonLabel) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['buttonLabel'], message: 'Set a button label for this action' });
  if (slide.action === 'SCREEN' && !(SLIDER_SCREENS as readonly string[]).includes(slide.target)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['target'], message: 'Choose a supported app screen' });
  if (['SERVICE', 'LAB_SEARCH'].includes(slide.action) && !slide.target) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['target'], message: 'Choose a service or search term' });
  if (slide.action === 'URL') {
    try {
      const url = new URL(slide.target);
      if (!['https:', 'http:'].includes(url.protocol)) throw new Error();
    } catch { ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['target'], message: 'Enter an http or https URL' }); }
  }
});
export const serviceSliderSchema = z.object({
  enabled: z.boolean(),
  autoplaySeconds: z.number().int().min(0).max(30).refine(value => value === 0 || value >= 3, 'Use 0 to disable autoplay, or 3–30 seconds'),
  slides: z.array(sliderSlideSchema).max(30),
}).strict().superRefine((config, ctx) => {
  if (new Set(config.slides.map(slide => slide.id)).size !== config.slides.length) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['slides'], message: 'Slide IDs must be unique' });
});
export type ServiceSliderConfig = z.infer<typeof serviceSliderSchema>;

/** Filtering occurs on the server as well as the app. An empty slider stays empty. */
export function publicSlider(config: ServiceSliderConfig): ServiceSliderConfig {
  return { ...config, slides: config.enabled ? config.slides.filter(slide => slide.isActive) : [] };
}

// These existing promos live on the server now, and remain editable like saved content.
const promos: Record<SliderPlacement, Array<[string, string, string, string, string, string?]>> = {
  HOME: [
    ['Get Flat ₹200 OFF on Doctor Home Visit', 'Expert care at your doorstep', 'assets/all_service/home_doctor_visit.png', 'FOR YOU', 'DOCTOR_HOME'],
  ],
  ALL_SERVICES: [
    ['Expert Nursing Care', 'Trusted nurses at your home, when you need it.', 'assets/all_service/service_headert.png', 'HOME CARE', 'NURSING'],
    ['Medicines Delivery', 'Get medicines delivered to your doorstep in 30 mins.', 'assets/all_service/medicines_delivery.png', 'FAST DELIVERY', 'PHARMACY'],
    ['Doctor Consultations', 'Book a home visit or online consult with expert doctors.', 'assets/all_service/dctore_constrution.png', 'EXPERT DOCTORS', 'DOCTOR_HOME'],
  ],
  NURSING: [
    ['Expert Nursing Care', 'Trusted nurses at your home, when you need it.', 'assets/all_service/service_headert.png', 'CLINICAL CARE', 'QUICK_CARE'],
    ['Post-Operative Care', 'Recover faster with specialized nursing support.', 'assets/all_service/nurshing_care.png', 'CLINICAL CARE', 'QUICK_CARE'],
    ['24/7 ICU At Home', 'Critical care equipment and expert staff at home.', 'assets/all_service/caretaker_services.png', 'CLINICAL CARE', 'LONG_TERM'],
  ],
  DOCTOR_HOME: [
    ['General Physician Visit', 'Trusted doctors at your home, when you need it.', 'assets/doctor_consult/header_conslut.png', 'HOME VISIT', 'DOCTOR_HOME'],
    ['Online Video Consult', 'Instant virtual consultation with top specialists.', 'assets/doctor_consult/header_conslut.png', 'TELECONSULT', 'DOCTOR_VIDEO'],
    ['Specialist Booking', 'Book appointments with top specialists near you.', 'assets/doctor_consult/header_conslut.png', 'SPECIALISTS', 'DOCTOR_HOME'],
  ],
  DOCTOR_VIDEO: [
    ['Online Video Consult', 'Instant virtual consultation with top specialists.', 'assets/doctor_consult/header_conslut.png', 'TELECONSULT', 'DOCTOR_VIDEO'],
  ],
  CARETAKER: [
    ['Compassionate Elderly Care', 'Daily activities, feeding & companionship at home', 'assets/all_service/caretaker_services.png', 'ELDERLY CARE', 'CARETAKER'],
    ['24/7 Monitoring', 'Round-the-clock care for your loved ones.', 'assets/all_service/nurshing_care.png', 'LIVE-IN CARE', 'CARETAKER'],
    ['Special Need Assistance', 'Expert caregivers for specific physical needs.', 'assets/all_service/service_headert.png', 'SPECIAL CARE', 'CARETAKER'],
  ],
  PHYSIOTHERAPY: [
    ['Expert Physiotherapy', 'Restore mobility, reduce pain, and improve fitness at home.', 'assets/all_service/service_headert.png', 'PHYSIOTHERAPY', 'PHYSIOTHERAPY'],
    ['Post-Surgery Rehab', 'Specialized care for faster recovery at home.', 'assets/all_service/physiotherapy_premium.png', 'REHAB CARE', 'PHYSIOTHERAPY'],
    ['Pain Management', 'Effective treatments for chronic pain relief.', 'assets/all_service/pt_assessment.png', 'WELLNESS', 'PHYSIOTHERAPY'],
  ],
  LAB_TESTS: [
    ['Full Body Checkups', 'Complete health screening packages from top labs.', 'assets/all_service/fullbody_banner.png', 'HEALTH CHECK', 'Full Body', 'LAB_SEARCH'],
    ['Fever Profile', 'Accurate fever diagnosis at your doorstep.', 'assets/all_service/fever_banner.png', 'FEVER CARE', 'Fever', 'LAB_SEARCH'],
    ['Special Offers', 'Buy 1 Get 1 Free on selected health packages.', 'assets/all_service/bogo_banner.png', 'BOGO OFFER', 'Diabetes', 'LAB_SEARCH'],
  ],
  // The two offer tiles under the Lab Tests quick actions (shown side by side).
  LAB_TESTS_PROMOS: [
    ['Buy 1 Get 1 Free', 'On select lab tests & checkups.', 'assets/all_service/bogo_banner.png', 'BOGO OFFER', 'checkup', 'LAB_SEARCH'],
    ['Full Body Checkup', 'Complete health screening at ₹899.', 'assets/all_service/fullbody_banner.png', 'HEALTH CHECK', 'Full Body', 'LAB_SEARCH'],
  ],
  PHARMACY: [
    ['Medicines at Your Doorstep', 'Order your medicines and essentials from home.', 'assets/home_screen/medicine_pharmacy/banner_1.png', 'PHARMACY', 'PHARMACY'],
    ['Everyday Health Essentials', 'Explore medicines, wellness and personal care.', 'assets/home_screen/medicine_pharmacy/banner_2.png', 'HEALTH & WELLNESS', 'PHARMACY'],
  ],
};
export function defaultSlider(placement: SliderPlacement): ServiceSliderConfig {
  return {
    enabled: true, autoplaySeconds: 4,
    slides: promos[placement].map(([title, description, image, tag, target, action], index) => ({
      id: `${placement.toLowerCase()}-${index + 1}`, isActive: true,
      title, description, image, tag, buttonLabel: placement === 'HOME' ? 'Book Now' : 'Explore', action: (action || 'SCREEN') as 'SCREEN' | 'LAB_SEARCH', target,
      backgroundStart: placement === 'HOME' ? '#EEFFFB' : '#12B7AE', backgroundEnd: placement === 'HOME' ? '#CFF7EE' : '#0F766E', textColor: placement === 'HOME' ? '#064E50' : '#FFFFFF',
    })),
  };
}
