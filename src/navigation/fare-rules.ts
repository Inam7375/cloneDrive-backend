export type FareRates = { base: number; perKm: number; perMin: number; minimum: number };

/** Suggested fare in whole PKR, rounded to the nearest 10. Only a suggestion: rider and driver still agree the fare. */
export function suggestFare(distanceKm: number, durationSec: number, r: FareRates) {
  const raw = r.base + r.perKm * distanceKm + r.perMin * (durationSec / 60);
  return Math.max(r.minimum, Math.round(raw / 10) * 10);
}

/** The rider's offer, a driver's ask and every counter must stay within 70%-150% of the suggested fare (owner rule). */
export function fareRange(suggested: number) {
  return { minFare: Math.ceil((suggested * 0.7) / 10) * 10, maxFare: Math.floor((suggested * 1.5) / 10) * 10 };
}

/** The 4 quick picks the app shows: one step below the suggestion, the suggestion, two above (240 -> 220, 240, 260, 280). */
export function fareOptions(suggested: number) {
  const step = Math.max(10, Math.round((suggested * 0.08) / 10) * 10);
  const { minFare, maxFare } = fareRange(suggested);
  return [-1, 0, 1, 2].map((k) => Math.min(maxFare, Math.max(minFare, suggested + k * step)));
}
