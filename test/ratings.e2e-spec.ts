import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { rideRequests, trips } from '../src/db/schema.js';
import { RealtimeGateway } from '../src/realtime/realtime.gateway.js';
import { createTestApp, makeDriver, makeUser } from './test-app.js';

const DAY = 86_400_000;

describe('Ratings and reports (e2e)', () => {
  let t: Awaited<ReturnType<typeof createTestApp>>;
  let app: INestApplication;
  const http = () => request(app.getHttpServer());

  /** A trip straight in the database. */
  const trip = async (riderId: string, driverId: string, status: 'completed' | 'in_progress' = 'completed', endedAgo = 0) => {
    const [req] = await t.db
      .insert(rideRequests)
      .values({
        riderId,
        vehicleType: 'car',
        pickupLat: 33.72,
        pickupLng: 73.05,
        pickupAddress: 'A',
        dropoffLat: 33.69,
        dropoffLng: 73.03,
        dropoffAddress: 'B',
        offeredFare: 400,
        status: 'accepted',
        expiresAt: new Date(),
      })
      .returning();
    const [row] = await t.db
      .insert(trips)
      .values({
        rideRequestId: req.id,
        riderId,
        driverId,
        agreedFare: 400,
        status,
        endedAt: status === 'completed' ? new Date(Date.now() - endedAgo) : null,
      })
      .returning();
    return row.id;
  };
  const rate = (auth: string, id: string, body: object) =>
    http().post(`/trips/${id}/rating`).set('authorization', auth).send(body);
  const report = (auth: string, id: string, body: object) =>
    http().post(`/trips/${id}/report`).set('authorization', auth).send(body);

  beforeAll(async () => {
    t = await createTestApp();
    app = t.app;
  });
  afterAll(() => app.close());

  it('the rider rates a completed trip once, within 7 days', async () => {
    const rider = await makeUser(app, t.db);
    const driver = await makeDriver(app, t.db);
    const stranger = await makeUser(app, t.db);
    const id = await trip(rider.id, driver.id);

    for (const bad of [{ stars: 0 }, { stars: 6 }, { stars: 4.5 }, { stars: 5, comment: 'x'.repeat(301) }, { stars: 5, tip: 1 }])
      await rate(rider.auth, id, bad).expect(400);
    await rate(driver.auth, id, { stars: 1 }).expect(200); // the driver rates the rider, separately
    await rate(stranger.auth, id, { stars: 1 }).expect(404);
    await rate(rider.auth, id, { stars: 5, comment: 'Safe and on time' }).expect(200);
    await rate(rider.auth, id, { stars: 1 }).expect(409);

    await rate(rider.auth, await trip(rider.id, driver.id, 'in_progress'), { stars: 5 }).expect(404);
    await rate(rider.auth, await trip(rider.id, driver.id, 'completed', 8 * DAY), { stars: 5 }).expect(404);
  });

  it('shows each driver\'s average on the trip ("New" = no ratings)', async () => {
    const rider = await makeUser(app, t.db);
    const driver = await makeDriver(app, t.db);
    await rate(rider.auth, await trip(rider.id, driver.id), { stars: 5 }).expect(200);
    await rate(rider.auth, await trip(rider.id, driver.id), { stars: 4 }).expect(200);
    await rate(rider.auth, await trip(rider.id, driver.id), { stars: 4 }).expect(200);

    await trip(rider.id, driver.id, 'in_progress');
    const current = await http().get('/trips/current').set('authorization', rider.auth).expect(200);
    expect(current.body.trip.driver.rating).toEqual({ average: 4.3, count: 3, cancelRate: 0 });

    const fresh = await makeDriver(app, t.db);
    const other = await makeUser(app, t.db);
    await trip(other.id, fresh.id, 'in_progress');
    const res = await http().get('/trips/current').set('authorization', other.auth).expect(200);
    expect(res.body.trip.driver.rating).toEqual({ average: null, count: 0, cancelRate: null });
  });

  it('either side reports a problem once; staff are alerted', async () => {
    const staff = vi.spyOn(app.get(RealtimeGateway), 'notifyStaff');
    const rider = await makeUser(app, t.db);
    const driver = await makeDriver(app, t.db);
    const stranger = await makeUser(app, t.db);
    const id = await trip(rider.id, driver.id, 'in_progress'); // during a trip too

    await report(rider.auth, id, { category: 'stolen_car', details: 'Something went wrong here' }).expect(400);
    await report(rider.auth, id, { category: 'other', details: 'short' }).expect(400);
    await report(stranger.auth, id, { category: 'other', details: 'Not my trip at all, though' }).expect(404);

    const res = await report(rider.auth, id, { category: 'asked_more_money', details: 'Driver asked for 200 extra' }).expect(201);
    expect(res.body).toEqual({ id: expect.any(String), status: 'open' });
    expect(staff).toHaveBeenCalledWith('report.created', { id: res.body.id, tripId: id, category: 'asked_more_money' });
    await report(rider.auth, id, { category: 'other', details: 'Reporting the same trip again' }).expect(409);
    await report(driver.auth, id, { category: 'rude_behaviour', details: 'Rider was abusive the whole way' }).expect(201);
  });
});
