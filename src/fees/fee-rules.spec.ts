import { addDays, feeFor, shiftDateOf, shiftWindow } from './fee-rules.js';

const car = { halfThreshold: 1300, halfFee: 180, fullThreshold: 2500, fullFee: 370 };
const bike = { halfThreshold: 550, halfFee: 90, fullThreshold: 1200, fullFee: 160 };

describe('fee rules', () => {
  it('applies the car tiers at their exact edges', () => {
    expect([0, 1299, 1300, 2499, 2500, 9000].map((e) => feeFor(e, car))).toEqual([0, 0, 180, 180, 370, 370]);
  });

  it('applies the bike tiers at their exact edges', () => {
    expect([549, 550, 1199, 1200, 5000].map((e) => feeFor(e, bike))).toEqual([0, 90, 90, 160, 160]);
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
