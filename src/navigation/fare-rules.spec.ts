import { suggestFare } from './fare-rules.js';

const car = { base: 100, perKm: 45, perMin: 5, minimum: 200 };

it('base + distance + time, rounded to 10', () => {
  expect(suggestFare(10, 20 * 60, car)).toBe(650); // 100 + 450 + 100
  expect(suggestFare(7.3, 14.5 * 60, car)).toBe(500); // 100 + 328.5 + 72.5 = 501 -> 500
});

it('never below the minimum', () => {
  expect(suggestFare(0.5, 60, car)).toBe(200);
});
