import { fareOptions, fareRange, suggestFare } from './fare-rules.js';

const car = { base: 100, perKm: 45, perMin: 5, minimum: 200 };

it('base + distance + time, rounded to 10', () => {
  expect(suggestFare(10, 20 * 60, car)).toBe(650); // 100 + 450 + 100
  expect(suggestFare(7.3, 14.5 * 60, car)).toBe(500); // 100 + 328.5 + 72.5 = 501 -> 500
});

it('never below the minimum', () => {
  expect(suggestFare(0.5, 60, car)).toBe(200);
});

it('range is 70% to 150% of the suggestion, inside on round 10s', () => {
  expect(fareRange(240)).toEqual({ minFare: 170, maxFare: 360 });
  expect(fareRange(100)).toEqual({ minFare: 70, maxFare: 150 });
});

it('4 picks around the suggestion, never outside the range', () => {
  expect(fareOptions(240)).toEqual([220, 240, 260, 280]);
  expect(fareOptions(100)).toEqual([90, 100, 110, 120]);
  expect(fareOptions(1000)).toEqual([920, 1000, 1080, 1160]);
});
