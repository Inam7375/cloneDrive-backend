import { addDays, blocksAt, feeFor, shiftDateOf, shiftWindow } from './fee-rules.js';

const car = { percent: 8, dailyCap: 400 };

describe('fee rules', () => {
  it('8% of each ride, rounded per ride, until the cap', () => {
    expect(feeFor([], car)).toBe(0);
    expect(feeFor([500], car)).toBe(40);
    expect(feeFor([245, 245], car)).toBe(40); // 19.6 -> 20, twice
    expect(feeFor([1000, 1000, 1000, 1000, 1000], car)).toBe(400); // exactly the cap
    expect(feeFor([1000, 1000, 1000, 1000, 1000, 2000], car)).toBe(400); // rides after the cap are free
  });

  it('blocks at 04:00 PKT on the 5th day (the shift day is day 1)', () => {
    expect(blocksAt('2026-12-01').toISOString()).toBe(shiftWindow('2026-12-05').start.toISOString());
  });

  it('ends the shift at 04:00 PKT, not midnight', () => {
    expect(shiftDateOf(new Date('2026-12-08T03:59:59+05:00'))).toBe('2026-12-07');
    expect(shiftDateOf(new Date('2026-12-08T04:00:00+05:00'))).toBe('2026-12-08');
    expect(shiftDateOf(new Date('2026-12-07T23:30:00+05:00'))).toBe('2026-12-07');
  });

  it('gives each shift a 24 h window from 04:00 PKT', () => {
    const { start, end } = shiftWindow('2026-12-07');
    expect(start.toISOString()).toBe('2026-12-06T23:00:00.000Z');
    expect(end.toISOString()).toBe('2026-12-07T23:00:00.000Z');
    expect(shiftDateOf(start)).toBe('2026-12-07');
    expect(shiftDateOf(new Date(end.getTime() - 1))).toBe('2026-12-07');
  });

  it('adds days across month and year ends', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
  });
});
