/** Home-visit calls are contact calls, never video consultations. */
export function doctorCallIsVoiceOnly(consultationType: string | undefined, requestedVoiceOnly: boolean): boolean {
  return consultationType === 'HOME_VISIT' || requestedVoiceOnly;
}

export function doctorCallAllowed(status: string | null | undefined, assigned: unknown): boolean {
  return !!assigned && ['ACCEPTED', 'ON_THE_WAY', 'ARRIVED', 'IN_PROGRESS']
    .includes(String(status ?? '').trim().toUpperCase());
}
