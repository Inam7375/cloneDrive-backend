import type { INestApplication } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { io, type Socket } from 'socket.io-client';
import request from 'supertest';
import { rideRequests, users } from '../src/db/schema.js';
import { createTestApp, makeDriver, makeUser, deviceOk, fakeValhalla } from './test-app.js';

// Islamabad, F-7 and around.
const PICKUP = { lat: 33.7215, lng: 73.056, address: 'F-7 Markaz, Islamabad' };
const DROPOFF = {
  lat: 33.69,
  lng: 73.03,
  address: 'Centaurus Mall, Islamabad',
};
const NEAR = { lat: 33.725, lng: 73.06 }; // ~0.5 km from pickup
const FAR = { lat: 33.6, lng: 73.05 }; // ~13 km away

describe('Rides (e2e)', () => {
  let app: INestApplication;
  let db: Awaited<ReturnType<typeof createTestApp>>['db'];
  let url: string;
  const sockets: Socket[] = [];
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    fakeValhalla();
    ({ app, db } = await createTestApp());
    await app.listen(0);
    url = await app.getUrl();
  });

  afterAll(async () => {
    sockets.forEach((s) => s.disconnect());
    await app.close();
  });

  const connect = (token: string) =>
    new Promise<Socket>((resolve, reject) => {
      const s = io(url, {
        path: '/realtime',
        auth: { token },
        transports: ['websocket'],
        reconnection: false,
      });
      sockets.push(s);
      s.once('ready', () => resolve(s));
      s.once('disconnect', () => reject(new Error('disconnected')));
      s.once('connect_error', reject);
    });
  const nextEvent = <T>(s: Socket, event: string) =>
    new Promise<T>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`no ${event} event`)),
        2000,
      );
      s.once(event, (payload: T) => {
        clearTimeout(timer);
        resolve(payload);
      });
    });

  const driverAt = async (
    spot: { lat: number; lng: number },
    opts?: Parameters<typeof makeDriver>[2],
  ) => {
    const driver = await makeDriver(app, db, opts);
    await http()
      .put('/driver/location')
      .set('authorization', driver.auth)
      .send({ ...spot, online: true, integrityToken: deviceOk(app, driver) })
      .expect(200);
    return driver;
  };
  const ride = (overrides: Record<string, unknown> = {}) => ({
    vehicleType: 'car',
    pickup: PICKUP,
    dropoff: DROPOFF,
    offeredFare: 500,
    ...overrides,
  });

  it('validates ride requests', async () => {
    const rider = await makeUser(app, db);
    const karachi = { lat: 24.86, lng: 67.0, address: 'Karachi' };
    await http()
      .post('/rides')
      .set('authorization', rider.auth)
      .send(ride({ pickup: karachi }))
      .expect(400);
    await http()
      .post('/rides')
      .set('authorization', rider.auth)
      .send(ride({ offeredFare: 10 }))
      .expect(400);
    // The route's suggested fare is 540 (fake Valhalla): offers must be 380-810.
    for (const offeredFare of [370, 820]) {
      const res = await http().post('/rides').set('authorization', rider.auth).send(ride({ offeredFare })).expect(400);
      expect(res.body.message).toBe('The fare must be between Rs 380 and Rs 810 for this trip');
    }
    await http()
      .post('/rides')
      .set('authorization', rider.auth)
      .send(ride({ riderId: 'x' }))
      .expect(400);
  });

  it('only lets approved drivers go online and offer', async () => {
    const stranger = await makeUser(app, db);
    await http()
      .put('/driver/location')
      .set('authorization', stranger.auth)
      .send({ ...NEAR, online: true, integrityToken: deviceOk(app, stranger) })
      .expect(403);
    await http()
      .get('/driver/ride-requests')
      .set('authorization', stranger.auth)
      .expect(403);
    const offline = await makeDriver(app, db);
    await http()
      .get('/driver/ride-requests')
      .set('authorization', offline.auth)
      .expect(409);
  });

  it('refuses sockets without a valid token', async () => {
    await expect(connect('not-a-token')).rejects.toThrow();
  });

  it('runs a ride end to end: request, offers, accept, trip', async () => {
    const rider = await makeUser(app, db);
    const near = await driverAt(NEAR);
    const counter = await driverAt(NEAR);
    const bike = await driverAt(NEAR, { vehicleType: 'bike' });
    const far = await driverAt(FAR);
    const [riderSocket, nearSocket] = await Promise.all([
      connect(rider.token),
      connect(near.token),
    ]);

    const pushed = nextEvent<{ id: string }>(nearSocket, 'ride.requested');
    const { body: created } = await http()
      .post('/rides')
      .set('authorization', rider.auth)
      .send(ride())
      .expect(201);
    expect((await pushed).id).toBe(created.id);
    expect(created).not.toHaveProperty('riderId');

    const seen = async (d: { auth: string }) =>
      (
        await http()
          .get('/driver/ride-requests')
          .set('authorization', d.auth)
          .expect(200)
      ).body.map((r: { id: string }) => r.id);
    expect(await seen(near)).toContain(created.id);
    expect(await seen(bike)).not.toContain(created.id);
    expect(await seen(far)).not.toContain(created.id);
    await http()
      .post(`/driver/ride-requests/${created.id}/offers`)
      .set('authorization', far.auth)
      .send({ amount: 500 })
      .expect(404);

    const offerPush = nextEvent<{ amount: number }>(riderSocket, 'ride.offer');
    const { body: offer } = await http()
      .post(`/driver/ride-requests/${created.id}/offers`)
      .set('authorization', near.auth)
      .send({ amount: 500 })
      .expect(200);
    expect((await offerPush).amount).toBe(500);
    await http()
      .post(`/driver/ride-requests/${created.id}/offers`)
      .set('authorization', counter.auth)
      .send({ amount: 900 })
      .expect(400); // a driver's ask is held to the same range
    await http()
      .post(`/driver/ride-requests/${created.id}/offers`)
      .set('authorization', counter.auth)
      .send({ amount: 450 })
      .expect(200);

    const { body: withOffers } = await http()
      .get(`/rides/${created.id}`)
      .set('authorization', rider.auth)
      .expect(200);
    expect(withOffers.offers.map((o: { amount: number }) => o.amount)).toEqual([
      450, 500,
    ]);
    expect(withOffers.offers[0].driver).toEqual(
      expect.objectContaining({ firstName: 'Bilal', plate: 'LEA-1234' }),
    );
    expect(JSON.stringify(withOffers.offers)).not.toMatch(/cnic|phone|userId/i);

    const outsider = await makeUser(app, db);
    await http()
      .get(`/rides/${created.id}`)
      .set('authorization', outsider.auth)
      .expect(404);
    await http()
      .post(`/rides/${created.id}/offers/${offer.id}/accept`)
      .set('authorization', outsider.auth)
      .expect(409);

    const acceptedPush = nextEvent<{ id: string }>(nearSocket, 'ride.accepted');
    const { body: trip } = await http()
      .post(`/rides/${created.id}/offers/${offer.id}/accept`)
      .set('authorization', rider.auth)
      .expect(200);
    expect(trip).toMatchObject({
      status: 'driver_assigned',
      agreedFare: 500,
      driverId: near.id,
    });
    expect((await acceptedPush).id).toBe(trip.id);
    await http()
      .post(`/rides/${created.id}/offers/${offer.id}/accept`)
      .set('authorization', rider.auth)
      .expect(409);

    await http()
      .get('/driver/ride-requests')
      .set('authorization', near.auth)
      .expect(409); // busy
    await http()
      .post('/rides')
      .set('authorization', rider.auth)
      .send(ride())
      .expect(409); // rider busy too

    const { body: current } = await http()
      .get('/trips/current')
      .set('authorization', rider.auth)
      .expect(200);
    expect(current.trip).toMatchObject({
      id: trip.id,
      role: 'rider',
      driverLocation: { lat: NEAR.lat, lng: NEAR.lng },
    });

    const act = (who: { auth: string }, action: string) =>
      http().post(`/trips/${trip.id}/${action}`).set('authorization', who.auth);
    await act(rider, 'start').expect(403);
    await act(near, 'start').expect(409); // must arrive first
    await act(outsider, 'arrive').expect(404);
    const tripPush = nextEvent<{ status: string }>(riderSocket, 'trip.updated');
    await act(near, 'arrive').expect(200);
    expect((await tripPush).status).toBe('driver_arrived');
    await act(near, 'start').expect(200);
    await act(rider, 'cancel').expect(409); // no cancelling mid-ride
    await act(near, 'complete').expect(200);
    const { body: confirmed } = await act(rider, 'confirm').expect(200);
    expect(confirmed).toMatchObject({
      status: 'completed',
      riderConfirmedEnd: true,
    });

    expect(
      (
        await http()
          .get('/trips/current')
          .set('authorization', near.auth)
          .expect(200)
      ).body.trip,
    ).toBeNull();
  });

  it('shows women-only requests to women drivers only', async () => {
    const rider = await makeUser(app, db);
    // Only women riders may ask for women drivers (gender from the profile, set once).
    await http().post('/rides').set('authorization', rider.auth).send(ride({ womenOnly: true })).expect(403);
    await http().put('/me/profile').set('authorization', rider.auth).send({ name: 'Sana', gender: 'male' }).expect(200);
    await http().post('/rides').set('authorization', rider.auth).send(ride({ womenOnly: true })).expect(403);
    await db.update(users).set({ gender: 'female' }).where(eq(users.id, rider.id)); // as support would
    const man = await driverAt(NEAR);
    const woman = await driverAt(NEAR, { gender: 'female' });
    const { body: created } = await http()
      .post('/rides')
      .set('authorization', rider.auth)
      .send(ride({ womenOnly: true }))
      .expect(201);
    await http()
      .post(`/driver/ride-requests/${created.id}/offers`)
      .set('authorization', man.auth)
      .send({ amount: 500 })
      .expect(404);
    await http()
      .post(`/driver/ride-requests/${created.id}/offers`)
      .set('authorization', woman.auth)
      .send({ amount: 500 })
      .expect(200);
  });

  it('never gives one driver two trips, even when two riders accept at once', async () => {
    const driver = await driverAt(NEAR);
    const riders = await Promise.all([makeUser(app, db), makeUser(app, db)]);
    const offers = [];
    for (const rider of riders) {
      const { body: created } = await http()
        .post('/rides')
        .set('authorization', rider.auth)
        .send(ride())
        .expect(201);
      const { body: offer } = await http()
        .post(`/driver/ride-requests/${created.id}/offers`)
        .set('authorization', driver.auth)
        .send({ amount: 500 })
        .expect(200);
      offers.push({ rider, rideId: created.id, offerId: offer.id });
    }
    const results = await Promise.all(
      offers.map((o) =>
        http()
          .post(`/rides/${o.rideId}/offers/${o.offerId}/accept`)
          .set('authorization', o.rider.auth),
      ),
    );
    expect(results.map((r) => r.status).sort((a, b) => a - b)).toEqual([
      200, 409,
    ]);
  });

  it('expires old requests and lets the rider cancel', async () => {
    const rider = await makeUser(app, db);
    const driver = await driverAt(NEAR);
    const { body: old } = await http()
      .post('/rides')
      .set('authorization', rider.auth)
      .send(ride())
      .expect(201);
    await db
      .update(rideRequests)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(rideRequests.id, old.id));
    await http()
      .post(`/driver/ride-requests/${old.id}/offers`)
      .set('authorization', driver.auth)
      .send({ amount: 500 })
      .expect(404);

    const { body: fresh } = await http()
      .post('/rides')
      .set('authorization', rider.auth)
      .send(ride())
      .expect(201); // old one no longer blocks
    await http()
      .post('/rides')
      .set('authorization', rider.auth)
      .send(ride())
      .expect(409); // one open request at a time
    await http()
      .post(`/driver/ride-requests/${fresh.id}/offers`)
      .set('authorization', driver.auth)
      .send({ amount: 500 })
      .expect(200);
    await http()
      .post(`/rides/${fresh.id}/cancel`)
      .set('authorization', rider.auth)
      .expect(200);
    await http()
      .post(`/rides/${fresh.id}/cancel`)
      .set('authorization', rider.auth)
      .expect(409);
    const { body } = await http()
      .get(`/rides/${fresh.id}`)
      .set('authorization', rider.auth)
      .expect(200);
    expect(body).toMatchObject({ status: 'cancelled', offers: [] });
  });
});
