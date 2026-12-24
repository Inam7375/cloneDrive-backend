import { and, between, lte, sql, type AnyColumn, type SQL } from 'drizzle-orm';

/** Islamabad, Rawalpindi, and Peshawar. Requests outside this box are refused. */
export const SERVICE_AREA = {
  minLat: 33.4,
  maxLat: 34.2,
  minLng: 71.3,
  maxLng: 73.4,
};
export const MATCH_RADIUS_KM = 5;

/** Great-circle distance in km, computed by Postgres. */
export function distanceKm(
  latCol: AnyColumn,
  lngCol: AnyColumn,
  lat: number,
  lng: number,
): SQL<number> {
  return sql<number>`6371 * acos(least(1, cos(radians(${lat})) * cos(radians(${latCol})) * cos(radians(${lngCol}) - radians(${lng})) + sin(radians(${lat})) * sin(radians(${latCol}))))`.mapWith(
    Number,
  );
}

/** Rows within `km` of the point: a cheap box filter (index-friendly), then the exact distance. */
export function within(
  latCol: AnyColumn,
  lngCol: AnyColumn,
  lat: number,
  lng: number,
  km = MATCH_RADIUS_KM,
): SQL {
  const dLat = km / 111;
  const dLng = km / (111 * Math.cos((lat * Math.PI) / 180));
  return and(
    between(latCol, lat - dLat, lat + dLat),
    between(lngCol, lng - dLng, lng + dLng),
    lte(distanceKm(latCol, lngCol, lat, lng), km),
  )!;
}

/** Great-circle distance in km, in JS (for a few rows already loaded). */
export function kmBetween(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
  const rad = Math.PI / 180;
  const h =
    Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lng - a.lng) * rad) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h)));
}

// Islamabad/Rawalpindi city traffic; roads are ~1.4x the straight line.
const CITY_KMH = { bike: 26, rickshaw: 18, car: 22, premium: 22 } as const;
const ROAD_FACTOR = 1.4;

/**
 * Rough minutes for a driver to reach the pickup, shown on offers (spec 2.1: "arrival time").
 * shortcut: straight line x 1.4 at city speed, no routing call per offer; use Valhalla if riders find it off.
 */
export function arrivalMinutes(km: number, vehicle: keyof typeof CITY_KMH) {
  return Math.max(1, Math.ceil(((km * ROAD_FACTOR) / CITY_KMH[vehicle]) * 60));
}
