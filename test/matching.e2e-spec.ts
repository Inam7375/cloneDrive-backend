import type { INestApplication } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { users } from '../src/db/schema.js';
import { RealtimeGateway } from '../src/realtime/realtime.gateway.js';
import { createTestApp, deviceOk, fakeValhalla, makeDriver, makeUser } from './test-app.js';

const PICKUP = { lat: 33.7213, lng: 73.0571, address: 'House 12, Street 4, F-7/2, Islamabad' };
const DROPOFF = { lat: 33.6938, lng: 73.0652, address: 'Blue Area, Islamabad' };
const NEAR = { lat: 33.735, lng: 73.06 };

// Fake Valhalla: suggested car fare 540, allowed 380-810.
describe('Matching: auto-match, rider counter, first name, location privacy (e2e)', () => {
  let t: Awaited<ReturnType<typeof createTestApp>>;
  let app: INestApplication;
  const http = () => request(app.getHttpServer());

  const driverAt = async () => {
    const d = await makeDriver(app, t.db);
    await http().put('/driver/location').set('authorization', d.auth).send({ ...NEAR, online: true, integrityToken: deviceOk(app, d) }).expect(200);
    return d;
  };
  const rider = async (name = 'Sara Khan Malik') => {
    const r = await makeUser(app, t.db);
    await t.db.update(users).set({ name }).where(eq(users.id, r.id));
    return r;
  };
  const newRide = async (auth: string, extra: object = {}) =>
    (await http().post('/rides').set('authorization', auth).send({ vehicleType: 'car', pickup: PICKUP, dropoff: DROPOFF, offeredFare: 500, ...extra }).expect(201))
      .body.id as string;
  const offer = (auth: string, id: string, amount: number) =>
    http().post(`/driver/ride-requests/${id}/offers`).set('authorization', auth).send({ amount });
  const feedItem = async (auth: string, id: string) =>
    ((await http().get('/driver/ride-requests').set('authorization', auth).expect(200)).body as { id: string }[]).find((r) => r.id === id) as Record<
      string,
      any
    >;
  const current = async (auth: string) => (await http().get('/trips/current').set('authorization', auth).expect(200)).body.trip;

  beforeAll(async () => {
    fakeValhalla();
    t = await createTestApp();
    app = t.app;
  });
  afterAll(() => app.close());

  it('drivers see the rider\'s first name only, with stars and cancel rate', async () => {
    const notify = vi.spyOn(app.get(RealtimeGateway), 'notify');
    const d = await driverAt();
    const r = await rider();
    const id = await newRide(r.auth);
    const item = await feedItem(d.auth, id);
    expect(item.rider).toEqual({ firstName: 'Sara', rating: { average: null, count: 0, cancelRate: null } });
    expect(JSON.stringify(item)).not.toContain('Khan');
    expect(notify).toHaveBeenCalledWith(expect.arrayContaining([d.id]), 'ride.requested', expect.objectContaining({ id, rider: expect.objectContaining({ firstName: 'Sara' }) }));
  });

  it('location sharing off: drivers see the pickup to ~500 m and no address until matched', async () => {
    const d = await driverAt();
    const r = await rider();
    const me = await http().put('/me/profile/location-sharing').set('authorization', r.auth).send({ showToDrivers: false }).expect(200);
    expect(me.body.showLocationToDrivers).toBe(false);
    const id = await newRide(r.auth);

    const item = await feedItem(d.auth, id);
    expect(item).toMatchObject({ pickupLat: 33.72, pickupLng: 73.055, pickupAddress: null, exactPickup: false });
    expect(item.distanceKm * 2).toBe(Math.round(item.distanceKm * 2)); // whole half-km
    expect(JSON.stringify(item)).not.toContain('House 12');
    const own = (await http().get(`/rides/${id}`).set('authorization', r.auth).expect(200)).body;
    expect(own).toMatchObject({ pickupLat: PICKUP.lat, pickupAddress: PICKUP.address }); // the rider sees their own

    const { body: o } = await offer(d.auth, id, 520).expect(200);
    await http().post(`/rides/${id}/offers/${o.id}/accept`).set('authorization', r.auth).expect(200);
    expect((await current(d.auth)).pickup).toEqual(PICKUP); // matched: the exact point
  });

  it('auto-match: the first driver to accept the rider\'s fare gets the ride at once', async () => {
    const notify = vi.spyOn(app.get(RealtimeGateway), 'notify');
    const [asker, taker, late] = [await driverAt(), await driverAt(), await driverAt()];
    const r = await rider();
    const id = await newRide(r.auth, { autoMatch: true });

    const ask = (await offer(asker.auth, id, 560).expect(200)).body;
    expect(ask.status).toBe('pending'); // a different price still waits for the rider
    const won = (await offer(taker.auth, id, 500).expect(200)).body;
    expect(won).toMatchObject({ status: 'accepted', tripId: expect.any(String) });
    expect(notify).toHaveBeenCalledWith([r.id, taker.id], 'ride.accepted', expect.objectContaining({ id: won.tripId, agreedFare: 500 }));
    await offer(late.auth, id, 500).expect(404); // no longer open
    expect((await current(r.auth)).driverId).toBe(taker.id);

    const plain = await newRide((await rider()).auth); // auto-match off: same fare still waits for the rider
    expect((await offer((await driverAt()).auth, plain, 500).expect(200)).body.status).toBe('pending');
  });

  it('counter: once per driver, between the two prices; the driver accepts at that price or declines', async () => {
    const notify = vi.spyOn(app.get(RealtimeGateway), 'notify');
    const d = await driverAt();
    const r = await rider();
    const id = await newRide(r.auth); // rider offers 500
    const { body: o } = await offer(d.auth, id, 600).expect(200);
    const counter = (amount: number, auth = r.auth) => http().post(`/rides/${id}/offers/${o.id}/counter`).set('authorization', auth).send({ amount });

    await counter(500).expect(400); // not above the rider's fare
    await counter(600).expect(400); // not below the ask
    await counter(550, (await rider()).auth).expect(404); // not their request
    await counter(550).expect(200);
    expect(notify).toHaveBeenCalledWith([d.id], 'ride.counter', { rideRequestId: id, offerId: o.id, amount: 550 });
    await counter(560).expect(409); // once

    const reply = (accept: boolean, auth = d.auth) => http().post(`/driver/ride-requests/${id}/counter`).set('authorization', auth).send({ accept });
    await reply(true, (await driverAt()).auth).expect(404); // not their offer
    await reply(false).expect(200);
    expect(notify).toHaveBeenCalledWith([r.id], 'ride.counter_declined', { rideRequestId: id, offerId: o.id });
    await reply(true).expect(404); // nothing waiting any more
    const offers = (await http().get(`/rides/${id}`).set('authorization', r.auth).expect(200)).body.offers;
    expect(offers[0]).toMatchObject({ amount: 600, counterAmount: 550, counterStatus: 'declined' });

    // A new ask clears the old counter, so the rider can counter again; accepting starts the trip at the counter.
    await offer(d.auth, id, 590).expect(200);
    await counter(570).expect(200);
    const trip = (await reply(true).expect(200)).body;
    expect(trip).toMatchObject({ agreedFare: 570, driverId: d.id, riderId: r.id });
    expect(notify).toHaveBeenCalledWith([r.id], 'ride.accepted', expect.objectContaining({ agreedFare: 570 }));
  });
});
