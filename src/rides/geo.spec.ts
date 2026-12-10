import { arrivalMinutes, kmBetween } from './geo.js';

describe('geo', () => {
  it('kmBetween: F-7 Markaz to Saddar Rawalpindi is about 13 km', () => {
    expect(kmBetween({ lat: 33.7213, lng: 73.0571 }, { lat: 33.5973, lng: 73.0479 })).toBeCloseTo(13.8, 0);
    expect(kmBetween({ lat: 33.7, lng: 73.0 }, { lat: 33.7, lng: 73.0 })).toBe(0);
  });

  it('arrivalMinutes: road distance at city speed, never 0', () => {
    expect(arrivalMinutes(0, 'car')).toBe(1);
    expect(arrivalMinutes(2, 'car')).toBe(8); // 2.8 km road at 22 km/h = 7.6 min
    expect(arrivalMinutes(2, 'bike')).toBe(7); // at 26 km/h = 6.5 min
  });
});
