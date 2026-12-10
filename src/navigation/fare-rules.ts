export type FareRates = { base: number; perKm: number; perMin: number; minimum: number };

/** Suggested fare in whole PKR, rounded to the nearest 10. Only a suggestion: rider and driver still agree the fare. */
export function suggestFare(distanceKm: number, durationSec: number, r: FareRates) {
  const raw = r.base + r.perKm * distanceKm + r.perMin * (durationSec / 60);
  return Math.max(r.minimum, Math.round(raw / 10) * 10);
}
