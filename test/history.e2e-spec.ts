import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { rideRequests, trips } from '../src/db/schema.js';
import { createTestApp, makeDriver, makeUser } from './test-app.js';

const DAY = 86_400_000;

describe('Trip history (e2e)', () => {
  let t: Awaited<ReturnType<typeof createTestApp>>;
  let app: INestApplication;
  const http = () => request(app.getHttpServer());
  let n = 0;

  /** A trip straight in the database; later calls are newer. */
  const trip = async (
    riderId: string,
    driverId: string,
    status: 'completed' | 'cancelled' | 'in_progress' = 'completed',
    endedAgo = 0,
  ) => {
    const createdAt = new Date(Date.now() - 30 * DAY + ++n * 60_000);
    const [req] = await t.db
      .insert(rideRequests)
      .values({
        riderId,
        vehicleType: 'bike',
        pickupLat: 33.72,
        pickupLng: 73.05,
        pickupAddress: `Pickup ${n}`,
        dropoffLat: 33.69,
        dropoffLng: 73.03,
        dropoffAddress: `Drop ${n}`,
        offeredFare: 300,
        status: 'accepted',
        expiresAt: createdAt,
      })
      .returning();
    const [row] = await t.db
      .insert(trips)
      .values({
        rideRequestId: req.id,
        riderId,
        driverId,
        agreedFare: 300 + n,
        status,
        cancelledBy: status === 'cancelled' ? riderId : null,
        createdAt,
        endedAt: status === 'completed' ? new Date(Date.now() - endedAgo) : null,
      })
      .returning();
    return row.id;
  };
  const history = (auth: string, query: string) =>
    http().get(`/trips/history?${query}`).set('authorization', auth);

  beforeAll(async () => {
    t = await createTestApp();
    app = t.app;
  });
  afterAll(() => app.close());

  it('needs sign-in and a valid mode/page', async () => {
    await http().get('/trips/history?as=rider').expect(401);
    const u = await makeUser(app, t.db);
    await history(u.auth, '').expect(400);
    await history(u.auth, 'as=admin').expect(400);
    await history(u.auth, 'as=rider&page=0').expect(400);
    expect((await history(u.auth, 'as=rider').expect(200)).body).toEqual({ hasMore: false, trips: [] });
  });

  it('rider: own finished trips, newest first, with the driver, rating state and report state', async () => {
    const rider = await makeUser(app, t.db);
    const other = await makeUser(app, t.db);
    const driver = await makeDriver(app, t.db);
    const old = await trip(rider.id, driver.id, 'completed', 8 * DAY);
    const cancelled = await trip(rider.id, driver.id, 'cancelled');
    const rated = await trip(rider.id, driver.id);
    const fresh = await trip(rider.id, driver.id);
    await trip(rider.id, driver.id, 'in_progress'); // active: not history
    await trip(other.id, driver.id); // someone else's
    await http().post(`/trips/${rated}/rating`).set('authorization', rider.auth).send({ stars: 3 }).expect(200);
    await http()
      .post(`/trips/${fresh}/report`)
      .set('authorization', rider.auth)
      .send({ category: 'other', details: 'Took a much longer route' })
      .expect(201);

    const { body } = await history(rider.auth, 'as=rider').expect(200);
    expect(body.trips.map((x: { id: string }) => x.id)).toEqual([fresh, rated, cancelled, old]);
    const [f, r, c, o] = body.trips;
    expect(f).toMatchObject({
      role: 'rider',
      status: 'completed',
      vehicleType: 'bike',
      pickupAddress: expect.stringMatching(/^Pickup/),
      driver: { firstName: 'Bilal', plate: 'LEA-1234' },
      myRating: null,
      canRate: true,
      reported: true,
    });
    expect(r).toMatchObject({ myRating: 3, canRate: false, reported: false });
    expect(c).toMatchObject({ status: 'cancelled', cancelledByMe: true, canRate: false });
    expect(o).toMatchObject({ canRate: false }); // over 7 days
    expect(f.driver).not.toHaveProperty('phone');
  });

  it('driver: trips driven, with no rider identity and never the rider\'s stars', async () => {
    const rider = await makeUser(app, t.db);
    const driver = await makeDriver(app, t.db);
    const id = await trip(rider.id, driver.id);
    await http().post(`/trips/${id}/rating`).set('authorization', rider.auth).send({ stars: 1 }).expect(200);

    const { body } = await history(driver.auth, 'as=driver').expect(200);
    expect(body.trips).toHaveLength(1);
    const [d] = body.trips;
    expect(d).toMatchObject({ id, role: 'driver', status: 'completed', reported: false, myRating: null, canRate: true });
    for (const hidden of ['driver', 'riderId', 'rider']) expect(d).not.toHaveProperty(hidden);
    expect(JSON.stringify(d)).not.toContain(rider.id);
    // myRating is the stars the driver gave the rider, never the rider's 1 star.
    await http().post(`/trips/${id}/rating`).set('authorization', driver.auth).send({ stars: 4 }).expect(200);
    expect((await history(driver.auth, 'as=driver').expect(200)).body.trips[0]).toMatchObject({ myRating: 4, canRate: false });
    expect((await history(rider.auth, 'as=driver').expect(200)).body.trips).toEqual([]); // drove nothing
  });

  it('pages 20 at a time', async () => {
    const rider = await makeUser(app, t.db);
    const driver = await makeDriver(app, t.db);
    for (let i = 0; i < 21; i++) await trip(rider.id, driver.id);
    const p1 = (await history(rider.auth, 'as=rider').expect(200)).body;
    const p2 = (await history(rider.auth, 'as=rider&page=2').expect(200)).body;
    expect([p1.trips.length, p1.hasMore, p2.trips.length, p2.hasMore]).toEqual([20, true, 1, false]);
  });
});
