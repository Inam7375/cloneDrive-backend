import type { INestApplication } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { trips } from '../src/db/schema.js';
import { RealtimeGateway } from '../src/realtime/realtime.gateway.js';
import { createTestApp, deviceOk, fakeValhalla, makeDriver, makeUser } from './test-app.js';

const PICKUP = { lat: 33.7213, lng: 73.0571, address: 'F-7/2, Islamabad' };
const DROPOFF = { lat: 33.6938, lng: 73.0652, address: 'Blue Area, Islamabad' };
const NEAR = { lat: 33.735, lng: 73.06 };

describe('Last role and the rate-your-ride pop-up (e2e)', () => {
  let t: Awaited<ReturnType<typeof createTestApp>>;
  let app: INestApplication;
  const http = () => request(app.getHttpServer());
  type U = { auth: string; id: string };

  const online = (d: U) => http().put('/driver/location').set('authorization', d.auth).send({ ...NEAR, online: true, integrityToken: deviceOk(app, d) });
  const ride = (r: U) => http().post('/rides').set('authorization', r.auth).send({ vehicleType: 'car', pickup: PICKUP, dropoff: DROPOFF, offeredFare: 500 });
  const role = (u: U, value: string) => http().put('/me/profile/role').set('authorization', u.auth).send({ role: value });
  /** A trip between r and d that the driver has ended. */
  const finishedTrip = async (r: U, d: U) => {
    await online(d).expect(200);
    const id = (await ride(r).expect(201)).body.id as string;
    const offer = (await http().post(`/driver/ride-requests/${id}/offers`).set('authorization', d.auth).send({ amount: 500 }).expect(200)).body;
    const trip = (await http().post(`/rides/${id}/offers/${offer.id}/accept`).set('authorization', r.auth).expect(200)).body;
    for (const step of ['arrive', 'start', 'complete']) await http().post(`/trips/${trip.id}/${step}`).set('authorization', d.auth).expect(200);
    return trip.id as string;
  };

  beforeAll(async () => {
    fakeValhalla();
    t = await createTestApp();
    app = t.app;
  });
  afterAll(() => app.close());

  it('remembers the last role; one side at a time', async () => {
    const d = await makeDriver(app, t.db); // an approved driver, in driver mode
    const r = await makeUser(app, t.db);
    expect((await http().get('/me/profile').set('authorization', r.auth).expect(200)).body.lastRole).toBe('rider');
    await role(r, 'boss').expect(400);

    // Driver mode: can go online, can't request a ride.
    await online(d).expect(200);
    await ride(d).expect(409);
    // Switching to passenger takes the driver offline and sticks across sign-ins.
    expect((await role(d, 'rider').expect(200)).body).toEqual({ lastRole: 'rider' });
    expect((await http().get('/me/profile').set('authorization', d.auth).expect(200)).body.lastRole).toBe('rider');
    await http().get('/driver/ride-requests').set('authorization', d.auth).expect(409); // offline now
    await online(d).expect(409);

    // A passenger with an open request can't switch to driver until it's cancelled.
    const id = (await ride(d).expect(201)).body.id as string;
    await role(d, 'driver').expect(409);
    await http().post(`/rides/${id}/cancel`).set('authorization', d.auth).expect(200);
    await role(d, 'driver').expect(200);
    await online(d).expect(200);
  });

  it('no switching mid-trip', async () => {
    const d = await makeDriver(app, t.db);
    const r = await makeUser(app, t.db);
    await online(d).expect(200);
    const id = (await ride(r).expect(201)).body.id as string;
    const offer = (await http().post(`/driver/ride-requests/${id}/offers`).set('authorization', d.auth).send({ amount: 500 }).expect(200)).body;
    await http().post(`/rides/${id}/offers/${offer.id}/accept`).set('authorization', r.auth).expect(200);
    await role(d, 'rider').expect(409);
    await role(r, 'driver').expect(409);
  });

  it('the pop-up waits until rated or skipped, and only for the rider', async () => {
    const d = await makeDriver(app, t.db);
    const r = await makeUser(app, t.db);
    const notify = vi.spyOn(app.get(RealtimeGateway), 'notify');
    const first = await finishedTrip(r, d);
    expect(notify).toHaveBeenCalledWith([r.id], 'trip.rate', { tripId: first });
    const second = await finishedTrip(r, d);

    // Offline phone: the next open asks the backend. Newest first.
    const pending = (await http().get('/trips/pending-ratings').set('authorization', r.auth).expect(200)).body.trips;
    expect(pending.map((p: { id: string }) => p.id)).toEqual([second, first]);
    expect(pending[0]).toMatchObject({ role: 'rider', canRate: true, driver: expect.any(Object) });
    expect((await http().get('/trips/pending-ratings').set('authorization', d.auth).expect(200)).body.trips).toEqual([]);

    // Rate one (comment optional), skip the other: nothing left.
    await http().post(`/trips/${second}/rating`).set('authorization', r.auth).send({ stars: 4 }).expect(200);
    await http().post(`/trips/${first}/rating/skip`).set('authorization', d.auth).expect(404); // not the rider
    await http().post(`/trips/${first}/rating/skip`).set('authorization', r.auth).expect(204);
    await http().post(`/trips/${first}/rating/skip`).set('authorization', r.auth).expect(204); // again: harmless
    expect((await http().get('/trips/pending-ratings').set('authorization', r.auth).expect(200)).body.trips).toEqual([]);

    // Skipping hides the pop-up only; rating from history still works within 7 days.
    await http().post(`/trips/${first}/rating`).set('authorization', r.auth).send({ stars: 5, comment: 'Smooth ride' }).expect(200);
  });

  it('closes after 7 days', async () => {
    const d = await makeDriver(app, t.db);
    const r = await makeUser(app, t.db);
    const id = await finishedTrip(r, d);
    await t.db.update(trips).set({ endedAt: new Date(Date.now() - 8 * 86_400_000) }).where(eq(trips.id, id));
    expect((await http().get('/trips/pending-ratings').set('authorization', r.auth).expect(200)).body.trips).toEqual([]);
  });
});
