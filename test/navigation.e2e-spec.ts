import type { INestApplication } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { auditLog } from '../src/db/schema.js';
import { createTestApp, makeUser } from './test-app.js';

const F7 = { lat: 33.72, lng: 73.05 };
const SADDAR = { lat: 33.6, lng: 73.05 };
const LAHORE = { lat: 31.52, lng: 74.35 };
const PESHAWAR = { lat: 34.0151, lng: 71.5249 };

const valhallaTrip = {
  trip: {
    summary: { length: 14.2, time: 1500.4 },
    legs: [
      {
        shape: 'abc_polyline6',
        maneuvers: [
          { type: 1, instruction: 'Drive south.', length: 0.4, time: 40, begin_shape_index: 0, end_shape_index: 3, verbal_pre_transition_instruction: 'Drive south.' },
          { type: 10, instruction: 'Turn right onto Murree Road.', street_names: ['Murree Road'], length: 13.8, time: 1460, begin_shape_index: 3, end_shape_index: 40 },
        ],
      },
    ],
  },
};

const photonHit = {
  features: [{ geometry: { coordinates: [73.0479, 33.7294] }, properties: { name: 'Jinnah Super Market', district: 'F-7', city: 'Islamabad' } }],
};

describe('Navigation (e2e)', () => {
  let app: INestApplication;
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let rider: Awaited<ReturnType<typeof makeUser>>;
  const calls: { url: URL; body?: any }[] = [];
  let valhalla: { status: number; body: unknown } = { status: 200, body: valhallaTrip };
  let photon: { status: number; body: unknown } | 'down' = { status: 200, body: photonHit };
  const http = () => request(app.getHttpServer());
  const as = (r: request.Test) => r.set('authorization', rider.auth);

  beforeAll(async () => {
    const realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.host.startsWith('valhalla.test')) {
        calls.push({ url, body: JSON.parse(init?.body as string) });
        return new Response(JSON.stringify(valhalla.body), { status: valhalla.status });
      }
      if (url.host.startsWith('photon.test')) {
        calls.push({ url });
        if (photon === 'down') throw new TypeError('fetch failed');
        return new Response(JSON.stringify(photon.body), { status: photon.status });
      }
      return realFetch(input, init);
    });
    ctx = await createTestApp();
    app = ctx.app;
    rider = await makeUser(app, ctx.db);
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    await app.close();
  });

  it('routes a bike with the motorcycle profile and returns maneuvers', async () => {
    const res = await as(http().post('/routes').send({ from: F7, to: SADDAR, vehicleType: 'bike' })).expect(200);
    expect(calls.at(-1)!.body).toMatchObject({ costing: 'motorcycle', locations: [{ lat: 33.72, lon: 73.05 }, { lat: 33.6, lon: 73.05 }] });
    expect(res.body).toMatchObject({ distanceKm: 14.2, durationSec: 1500, shape: 'abc_polyline6' });
    expect(res.body.maneuvers[1]).toMatchObject({ type: 10, instruction: 'Turn right onto Murree Road.', streetNames: ['Murree Road'], beginShapeIndex: 3 });

    await as(http().post('/routes').send({ from: F7, to: SADDAR, vehicleType: 'car' })).expect(200);
    expect(calls.at(-1)!.body.costing).toBe('auto');
  });

  it('needs sign-in, and refuses routes far outside the region', async () => {
    await http().post('/routes').send({ from: F7, to: SADDAR, vehicleType: 'car' }).expect(401);
    await as(http().post('/routes').send({ from: F7, to: LAHORE, vehicleType: 'car' })).expect(400);
  });

  it('suggests a fare from distance and time', async () => {
    const res = await as(http().post('/fares/estimate').send({ pickup: F7, dropoff: SADDAR, vehicleType: 'car' })).expect(200);
    // car seed: 100 + 45 x 14.2 + 5 x 25.0 = 864 -> 860
    expect(res.body).toEqual({
      distanceKm: 14.2,
      durationMin: 25,
      suggestedFare: 860,
      minFare: 610, // 70%, up to the next 10
      maxFare: 1290, // 150%
      fareOptions: [790, 860, 930, 1000],
      shape: 'abc_polyline6',
    });
    const bike = await as(http().post('/fares/estimate').send({ pickup: F7, dropoff: SADDAR, vehicleType: 'bike' })).expect(200);
    expect(bike.body.suggestedFare).toBe(400); // 40 + 22 x 14.2 + 2 x 25.0 = 402.4 -> 400
  });

  it('turns Valhalla failures into clean errors', async () => {
    valhalla = { status: 400, body: { error_code: 442, error: 'No path could be found for input' } };
    const none = await as(http().post('/routes').send({ from: F7, to: SADDAR, vehicleType: 'car' })).expect(422);
    expect(JSON.stringify(none.body)).not.toContain('442');
    valhalla = { status: 500, body: {} };
    await as(http().post('/routes').send({ from: F7, to: SADDAR, vehicleType: 'car' })).expect(503);
    valhalla = { status: 200, body: valhallaTrip };
  });

  it('search: our landmarks first, then Photon limited to the region; text matched literally', async () => {
    const staff = await makeUser(app, ctx.db, 'ops');
    const added = await http()
      .post('/admin/landmarks')
      .set(staff.dash)
      .send({ name: 'Jinnah Super gate 2 (rickshaw stand)', lat: 33.7285, lng: 73.0472 })
      .expect(201);
    await as(http().post('/admin/landmarks').send({ name: 'Nope', ...F7 })).expect(401);

    const res = await as(http().get('/places/search').query({ q: 'jinnah super', lat: 33.72, lng: 73.05 })).expect(200);
    expect(res.body[0]).toMatchObject({ name: 'Jinnah Super gate 2 (rickshaw stand)', source: 'landmark' });
    expect(res.body[1]).toEqual({ name: 'Jinnah Super Market', address: 'F-7, Islamabad', lat: 33.7294, lng: 73.0479, source: 'osm' });
    const photonUrl = calls.at(-1)!.url;
    expect(photonUrl.searchParams.get('bbox')).toBe('71.3,33.4,73.4,34.2');
    expect(photonUrl.searchParams.get('q')).toBe('jinnah super');

    const wild = await as(http().get('/places/search').query({ q: '%%' })).expect(200);
    expect(wild.body.filter((p: { source: string }) => p.source === 'landmark')).toEqual([]);

    await http().delete(`/admin/landmarks/${added.body.id}`).set(staff.dash).expect(200);
    const actions = (await ctx.db.select().from(auditLog).where(eq(auditLog.actorId, staff.id))).map((a) => a.action);
    expect(actions).toEqual(expect.arrayContaining(['landmark.added', 'landmark.removed']));
  });

  it('reverse geocodes a dropped pin; Photon down is a 503', async () => {
    const res = await as(http().get('/places/reverse').query(F7)).expect(200);
    expect(res.body.name).toBe('Jinnah Super Market');
    photon = 'down';
    await as(http().get('/places/reverse').query(F7)).expect(503);
    photon = { status: 200, body: photonHit };
    await as(http().get('/places/reverse').query(PESHAWAR)).expect(200);
    await as(http().get('/places/reverse').query(LAHORE)).expect(400);
  });
});
