/** Only an ongoing journey may share a provider location and calculate travel ETA. */
export const isTravellingToPatient = (status: string): boolean =>
  ['ON_THE_WAY', 'EN_ROUTE_TO_PICKUP', 'TRANSPORTING'].includes(status.toUpperCase());

export const isFreshTrackingFix = (lastUpdate: string, now = Date.now()): boolean => {
  const age = now - Number(lastUpdate);
  return Number.isFinite(age) && age >= -30_000 && age <= 120_000;
};
