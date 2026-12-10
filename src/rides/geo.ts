import { and, between, lte, sql, type AnyColumn, type SQL } from 'drizzle-orm';

/** Islamabad + Rawalpindi. Requests outside this box are refused. */
export const SERVICE_AREA = {
  minLat: 33.4,
  maxLat: 33.85,
  minLng: 72.75,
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
