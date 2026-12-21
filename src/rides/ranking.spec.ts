import { tierOf } from './ranking.js';

it('tiers need rides, score and a low cancel rate together', () => {
  expect(tierOf(0, null, null)).toBe('bronze');
  expect(tierOf(49, 5, 0)).toBe('bronze');
  expect(tierOf(50, 4.5, 10)).toBe('silver');
  expect(tierOf(50, 4.5, 11)).toBe('bronze');
  expect(tierOf(200, 4.7, 5)).toBe('gold');
  expect(tierOf(200, 4.69, 0)).toBe('silver');
  expect(tierOf(500, 4.8, 3)).toBe('platinum');
  expect(tierOf(500, 4.8, 4)).toBe('gold');
  expect(tierOf(900, null, 0)).toBe('bronze'); // no ratings yet
});
