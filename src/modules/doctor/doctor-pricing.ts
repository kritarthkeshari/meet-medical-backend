import { calculateDoctorConsultationFare } from '../../utils/pricing';

/**
 * What a doctor consultation costs, and who the money goes to.
 *
 * A doctor has their own consultation fee, which is theirs in full. An admin
 * can add Docnity's commission on top. The patient pays the two together; the
 * doctor's wallet receives only the fee, and the commission is Docnity's.
 *
 *   doctor fee 1500 + commission 500  →  patient pays 2000, doctor earns 1500
 *
 * Every screen a patient sees and every booking a patient makes is priced
 * through here, so the figure shown and the figure charged cannot drift apart.
 */

export interface DoctorPrice {
  /** The doctor's own fee — what reaches their wallet. Null when never set. */
  doctorFee: number | null;
  /** Docnity's share, on top of the fee. */
  platformCommission: number;
  /** What the patient pays. Null only when the doctor has no fee at all. */
  total: number | null;
}

const whole = (value: unknown): number | null => {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
};

export interface DoctorPricingProfile {
  consultationFee?: number | null;
  platformCommission?: number | null;
  homeConsultationFee?: number | null;
  videoConsultationFee?: number | null;
  homePlatformCommission?: number | null;
  videoPlatformCommission?: number | null;
}

export function doctorPrice(profile: DoctorPricingProfile, type: 'VIDEO' | 'HOME_VISIT' = 'HOME_VISIT'): DoctorPrice {
  const video = type === 'VIDEO';
  const doctorFee = whole((video ? profile.videoConsultationFee : profile.homeConsultationFee) ?? profile.consultationFee);
  const platformCommission = whole((video ? profile.videoPlatformCommission : profile.homePlatformCommission) ?? profile.platformCommission) ?? 0;
  return { doctorFee, platformCommission, total: doctorFee === null ? null : doctorFee + platformCommission };
}

export function consultationPrice(profile: DoctorPricingProfile, consultationType: 'VIDEO' | 'HOME_VISIT') {
  const price = doctorPrice(profile, consultationType);
  const doctorFee = price.doctorFee ?? calculateDoctorConsultationFare(consultationType);
  return { doctorFee, platformCommission: price.platformCommission, total: doctorFee + price.platformCommission };
}

export function doctorPricing(profile: DoctorPricingProfile) {
  const home = consultationPrice(profile, 'HOME_VISIT');
  const video = consultationPrice(profile, 'VIDEO');
  return { home: { ...home, patientPrice: home.total }, video: { ...video, patientPrice: video.total } };
}

export function withPatientPrice<T extends DoctorPricingProfile>(profile: T) {
  const home = consultationPrice(profile, 'HOME_VISIT');
  const video = consultationPrice(profile, 'VIDEO');
  return { ...profile, consultationFee: home.total, doctorFee: home.doctorFee,
    platformCommission: home.platformCommission,
    homePatientPrice: home.total, videoPatientPrice: video.total,
    homeDoctorFee: home.doctorFee, videoDoctorFee: video.doctorFee,
  };
}
