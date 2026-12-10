import type { INestApplication } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { driverLocations, rideRequests, tripShares, trips } from '../src/db/schema.js';
import { createTestApp, makeDriver, makeUser } from './test-app.js';

describe('Share trip (e2e)', () => {
  let t: Awaited<ReturnType<typeof createTestApp>>;
  let app: INestApplication;
  const http = () => request(app.getHttpServer());

  const trip = async (riderId: string, driverId: string) => {
    const [req] = await t.db
      .insert(rideRequests)
      .values({
        riderId,
        vehicleType: 'car',
        pickupLat: 33.72,
        pickupLng: 73.05,
        pickupAddress: 'F-7 Markaz',
        dropoffLat: 33.69,
        dropoffLng: 73.03,
        dropoffAddress: 'Blue Area',
        offeredFare: 400,
        status: 'accepted',
        expiresAt: new Date(),
      })
      .returning();
    const [row] = await t.db
      .insert(trips)
      .values({ rideRequestId: req.id, riderId, driverId, agreedFare: 400, status: 'in_progress', startedAt: new Date() })
      .returning();
    return row.id;
  };
  const share = (auth: string, id: string) => http().post(`/trips/${id}/share`).set('authorization', auth);
  const tokenOf = (url: string) => new URL(url).pathname.split('/').pop()!;

  beforeAll(async () => {
    t = await createTestApp();
    app = t.app;
  });
  afterAll(() => app.close());

  it('the rider (or driver) gets a link; family see the car, destination and live position, no personal data', async () => {
    const rider = await makeUser(app, t.db);
    const driver = await makeDriver(app, t.db);
    const stranger = await makeUser(app, t.db);
    const id = await trip(rider.id, driver.id);
    await t.db.insert(driverLocations).values({ driverId: driver.id, lat: 33.7, lng: 73.04, online: true });

    await share(stranger.auth, id).expect(404);
    const { body } = await share(rider.auth, id).expect(201);
    expect(body.url).toMatch(/^https:\/\/track\.test\/t\/[A-Za-z0-9_-]{43}$/);
    await share(driver.auth, id).expect(201); // the driver can share too

    const seen = (await http().get(`/track/${tokenOf(body.url)}`).expect(200)).body; // no sign-in: it's for family
    expect(seen).toMatchObject({
      kind: 'trip',
      status: 'in_progress',
      pickupAddress: 'F-7 Markaz',
      dropoffAddress: 'Blue Area',
      driverFirstName: 'Bilal',
      vehicle: 'White Suzuki Alto · LEA-1234',
      driver: { lat: 33.7, lng: 73.04 },
    });
    const text = JSON.stringify(seen);
    for (const secret of [rider.id, driver.id, id, '+923']) expect(text).not.toContain(secret);
    expect(JSON.stringify(await t.db.select().from(tripShares))).not.toContain(tokenOf(body.url)); // only the hash
  });

  it('the link stops working when the trip ends; at most 5 links each; unknown tokens are 404', async () => {
    const rider = await makeUser(app, t.db);
    const driver = await makeDriver(app, t.db);
    const id = await trip(rider.id, driver.id);
    const urls: string[] = [];
    for (let i = 0; i < 5; i++) urls.push((await share(rider.auth, id).expect(201)).body.url);
    await share(rider.auth, id).expect(409);

    await t.db.update(trips).set({ status: 'completed', endedAt: new Date() }).where(eq(trips.id, id));
    await http().get(`/track/${tokenOf(urls[0])}`).expect(410);
    await share(rider.auth, id).expect(404); // finished trips can't be shared
    await http().get(`/track/${'A'.repeat(43)}`).expect(404);
  });
});
