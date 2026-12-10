/** Pakistan has no daylight saving: PKT is always UTC+5. A shift runs 04:00 to 04:00 PKT. */
const SHIFT_START_OFFSET_MS = (5 - 4) * 3_600_000; // UTC+5, shifted back 4 h so 04:00 PKT becomes midnight
const DAY_MS = 86_400_000;

/** The shift (YYYY-MM-DD) an instant belongs to. 03:59 PKT still counts as the previous day's shift. */
export function shiftDateOf(instant: Date): string {
  return new Date(instant.getTime() + SHIFT_START_OFFSET_MS).toISOString().slice(0, 10);
}

/** [start, end) of a shift in absolute time. */
export function shiftWindow(shiftDate: string): { start: Date; end: Date } {
  const start = new Date(`${shiftDate}T04:00:00+05:00`);
  return { start, end: new Date(start.getTime() + DAY_MS) };
}

export function addDays(shiftDate: string, days: number): string {
  return new Date(Date.parse(`${shiftDate}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

export type FeeTiers = { halfThreshold: number; halfFee: number; fullThreshold: number; fullFee: number };

/** No fee below the half threshold, the half fee up to the full threshold, then the capped full fee. */
export function feeFor(earnings: number, t: FeeTiers): number {
  if (earnings >= t.fullThreshold) return t.fullFee;
  if (earnings >= t.halfThreshold) return t.halfFee;
  return 0;
}

/** A driver is blocked once any bill has stayed unpaid this long. */
export const BLOCK_AFTER_DAYS = 7;
