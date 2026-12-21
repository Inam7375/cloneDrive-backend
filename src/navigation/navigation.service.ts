import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, asc, desc, eq, ilike, lte, sql } from 'drizzle-orm';
import type { Database } from '../db/database.js';
import { auditLog, fareConfig, landmarks } from '../db/schema.js';
import { shiftDateOf } from '../fees/fee-rules.js';
import { distanceKm, SERVICE_AREA } from '../rides/geo.js';
import { fareOptions, fareRange, suggestFare } from './fare-rules.js';
import { Geocoder, Router, type LatLng, type Place, type Vehicle } from './map-services.js';

const BBOX: [number, number, number, number] = [SERVICE_AREA.minLng, SERVICE_AREA.minLat, SERVICE_AREA.maxLng, SERVICE_AREA.maxLat];
type Staff = { id: string; ip: string | undefined };

@Injectable()
export class NavigationService {
  constructor(
    @InjectDrizzle() private readonly db: Database,
    private readonly router: Router,
    private readonly geocoder: Geocoder,
  ) {}

  /** Route with turn-by-turn maneuvers. The app also calls this to re-route when it goes off route. */
  route(from: LatLng, to: LatLng, vehicle: Vehicle) {
    return this.router.route(from, to, vehicle);
  }

  /** What the rider sees before proposing a fare. */
  async estimate(pickup: LatLng, dropoff: LatLng, vehicle: Vehicle) {
    const route = await this.router.route(pickup, dropoff, vehicle);
    const [rates] = await this.db
      .select()
      .from(fareConfig)
      .where(and(eq(fareConfig.vehicleType, vehicle), lte(fareConfig.effectiveFrom, shiftDateOf(new Date()))))
      .orderBy(desc(fareConfig.effectiveFrom))
      .limit(1);
    if (!rates) throw new Error(`No fare rates configured for ${vehicle}`);
    const suggestedFare = suggestFare(route.distanceKm, route.durationSec, rates);
    return {
      distanceKm: Math.round(route.distanceKm * 10) / 10,
      durationMin: Math.ceil(route.durationSec / 60),
      suggestedFare,
      ...fareRange(suggestedFare),
      fareOptions: fareOptions(suggestedFare),
      shape: route.shape,
    };
  }

  /** Our landmarks first (nearest first when the app sends its position), then OpenStreetMap. */
  async search(q: string, near?: LatLng): Promise<Place[]> {
    const pattern = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`; // the user's text is matched literally
    const ours = await this.db
      .select({ name: landmarks.name, lat: landmarks.lat, lng: landmarks.lng })
      .from(landmarks)
      .where(ilike(landmarks.name, pattern))
      .orderBy(near ? asc(distanceKm(landmarks.lat, landmarks.lng, near.lat, near.lng)) : asc(sql`lower(${landmarks.name})`))
      .limit(5);
    const osm = await this.geocoder.search(q, BBOX, near);
    return [...ours.map((l) => ({ ...l, address: '', source: 'landmark' as const })), ...osm].slice(0, 10);
  }

  /** The address under a dropped pin. */
  async reverse(at: LatLng) {
    const place = await this.geocoder.reverse(at);
    if (!place) throw new NotFoundException('No address here');
    return place;
  }

  // ---------- Staff ----------

  listLandmarks(page: number) {
    return this.db
      .select()
      .from(landmarks)
      .orderBy(asc(landmarks.name), asc(landmarks.id))
      .limit(100)
      .offset((page - 1) * 100);
  }

  addLandmark(staff: Staff, input: { name: string } & LatLng) {
    return this.db.transaction(async (tx) => {
      const [row] = await tx.insert(landmarks).values({ ...input, createdBy: staff.id }).returning();
      await tx.insert(auditLog).values({ actorId: staff.id, action: 'landmark.added', target: `landmark:${row.id}`, ip: staff.ip });
      return row;
    });
  }

  removeLandmark(staff: Staff, id: string) {
    return this.db.transaction(async (tx) => {
      const [row] = await tx.delete(landmarks).where(eq(landmarks.id, id)).returning({ id: landmarks.id });
      if (!row) throw new NotFoundException();
      await tx.insert(auditLog).values({ actorId: staff.id, action: 'landmark.removed', target: `landmark:${id}`, ip: staff.ip });
      return { ok: true };
    });
  }
}
