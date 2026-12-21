import { Inject, Injectable, Logger, ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common';
import { CONFIG, type Config } from '../config.js';

export type LatLng = { lat: number; lng: number };
export type Vehicle = 'bike' | 'rickshaw' | 'car' | 'premium';
// Rickshaws are slow and kept off motorways, like a scooter.
const COSTING: Record<Vehicle, string> = { bike: 'motorcycle', rickshaw: 'motor_scooter', car: 'auto', premium: 'auto' };

export type Maneuver = {
  type: number; // Valhalla maneuver type: the app maps it to its own Urdu phrase, with `instruction` as the English fallback
  instruction: string;
  verbalPre?: string;
  streetNames: string[];
  lengthKm: number;
  durationSec: number;
  beginShapeIndex: number;
  endShapeIndex: number;
};
export type Route = { distanceKm: number; durationSec: number; shape: string; maneuvers: Maneuver[] };
export type Place = { name: string; address: string; lat: number; lng: number; source: 'landmark' | 'osm' };

const TIMEOUT_MS = 5_000;

/** Calls a private map service. Its errors never reach the client: they become 503 (down) or the caller's 422. */
async function call(url: URL, init: RequestInit | undefined, logger: Logger): Promise<{ status: number; body: any }> {
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
    return { status: res.status, body: await res.json().catch(() => null) };
  } catch (error) {
    logger.error(`${url.host} unreachable`, error as Error);
    throw new ServiceUnavailableException('Maps are temporarily unavailable');
  }
}

/** Self-hosted Valhalla, with the costing for each vehicle type. */
@Injectable()
export class Router {
  private readonly logger = new Logger('Valhalla');

  constructor(@Inject(CONFIG) private readonly config: Config) {}

  async route(from: LatLng, to: LatLng, vehicle: Vehicle): Promise<Route> {
    const { status, body } = await call(
      new URL('/route', this.config.VALHALLA_URL),
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          locations: [from, to].map((p) => ({ lat: p.lat, lon: p.lng })),
          costing: COSTING[vehicle],
          directions_options: { units: 'kilometers', language: 'en-US' },
        }),
      },
      this.logger,
    );
    if (status === 400) throw new UnprocessableEntityException('No road route between these points');
    const leg = body?.trip?.legs?.[0];
    if (status !== 200 || !leg) {
      this.logger.error(`Valhalla answered ${status}`);
      throw new ServiceUnavailableException('Maps are temporarily unavailable');
    }
    return {
      distanceKm: body.trip.summary.length,
      durationSec: Math.round(body.trip.summary.time),
      shape: leg.shape, // polyline, 6-digit precision
      maneuvers: (leg.maneuvers ?? []).map((m: any) => ({
        type: m.type,
        instruction: m.instruction,
        verbalPre: m.verbal_pre_transition_instruction,
        streetNames: m.street_names ?? [],
        lengthKm: m.length,
        durationSec: Math.round(m.time),
        beginShapeIndex: m.begin_shape_index,
        endShapeIndex: m.end_shape_index,
      })),
    };
  }
}

/** Self-hosted Photon (OpenStreetMap address search). */
@Injectable()
export class Geocoder {
  private readonly logger = new Logger('Photon');

  constructor(@Inject(CONFIG) private readonly config: Config) {}

  async search(q: string, bbox: [number, number, number, number], near?: LatLng): Promise<Place[]> {
    const url = new URL('/api', this.config.PHOTON_URL);
    url.searchParams.set('q', q);
    url.searchParams.set('limit', '10');
    url.searchParams.set('bbox', bbox.join(','));
    if (near) {
      url.searchParams.set('lat', String(near.lat));
      url.searchParams.set('lon', String(near.lng));
    }
    return this.places(url);
  }

  async reverse(at: LatLng): Promise<Place | null> {
    const url = new URL('/reverse', this.config.PHOTON_URL);
    url.searchParams.set('lat', String(at.lat));
    url.searchParams.set('lon', String(at.lng));
    url.searchParams.set('limit', '1');
    return (await this.places(url))[0] ?? null;
  }

  private async places(url: URL): Promise<Place[]> {
    const { status, body } = await call(url, undefined, this.logger);
    if (status !== 200 || !Array.isArray(body?.features)) {
      this.logger.error(`Photon answered ${status}`);
      throw new ServiceUnavailableException('Address search is temporarily unavailable');
    }
    return body.features.map((f: any) => {
      const p = f.properties ?? {};
      const street = [p.housenumber, p.street].filter(Boolean).join(' ');
      const name = p.name || street || 'Unnamed place';
      return {
        name,
        address: [p.name ? street : '', p.district, p.city].filter(Boolean).join(', '),
        lat: f.geometry.coordinates[1],
        lng: f.geometry.coordinates[0],
        source: 'osm' as const,
      };
    });
  }
}
