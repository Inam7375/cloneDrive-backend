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

export type FeeRule = { percent: number; dailyCap: number };

/** The owner's rule: a percent of each completed ride (rounded per ride) until the day's cap; nothing more after it. */
export function feeFor(fares: number[], r: FeeRule): number {
  return Math.min(r.dailyCap, fares.reduce((sum, fare) => sum + Math.round((fare * r.percent) / 100), 0));
}

/** The daily reminder starts once a day's dues are this many shift days old. */
export const REMIND_AFTER_DAYS = 2;
/** A day's dues still unpaid when its 5th day starts (the shift day itself is day 1) block going online. */
export const BLOCK_ON_DAY = 5;

export function blocksAt(shiftDate: string): Date {
  return shiftWindow(addDays(shiftDate, BLOCK_ON_DAY - 1)).start;
}
