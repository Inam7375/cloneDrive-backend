import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { RealtimeGateway } from '../src/realtime/realtime.gateway.js';
import { createTestApp, deviceOk, fakeValhalla, makeDriver, makeUser } from './test-app.js';

const PICKUP = { lat: 33.7213, lng: 73.0571, address: 'F-7 Markaz, Islamabad' };
const DROPOFF = { lat: 33.6938, lng: 73.0652, address: 'Blue Area, Islamabad' };
const NEAR = { lat: 33.735, lng: 73.06 }; // ~1.5 km from the pickup

describe('Haggling: decline, raise fare, arrival time (e2e)', () => {
  let t: Awaited<ReturnType<typeof createTestApp>>;
  let app: INestApplication;
  const http = () => request(app.getHttpServer());

  const driverAt = async (spot: { lat: number; lng: number }) => {
    const d = await makeDriver(app, t.db);
    await http()
      .put('/driver/location')
      .set('authorization', d.auth)
      .send({ ...spot, online: true, integrityToken: deviceOk(app, d) })
      .expect(200);
    return d;
  };
  const newRide = async (auth: string, offeredFare = 500) =>
    (
      await http()
        .post('/rides')
        .set('authorization', auth)
        .send({ vehicleType: 'car', pickup: PICKUP, dropoff: DROPOFF, offeredFare })
        .expect(201)
    ).body.id as string;
  const offer = (auth: string, id: string, amount: number) =>
    http().post(`/driver/ride-requests/${id}/offers`).set('authorization', auth).send({ amount });
  const feed = async (auth: string) =>
    (await http().get('/driver/ride-requests').set('authorization', auth).expect(200)).body as { id: string; offeredFare: number }[];

  beforeAll(async () => {
    fakeValhalla();
    t = await createTestApp();
    app = t.app;
  });
  afterAll(() => app.close());

  it('offers show how many minutes away the driver is', async () => {
    const notify = vi.spyOn(app.get(RealtimeGateway), 'notify');
    const rider = await makeUser(app, t.db);
    const d = await driverAt(NEAR);
    const id = await newRide(rider.auth);
    await offer(d.auth, id, 550).expect(200);
    expect(notify).toHaveBeenCalledWith([rider.id], 'ride.offer', expect.objectContaining({ amount: 550, arrivalMinutes: 6 }));
    const { body } = await http().get(`/rides/${id}`).set('authorization', rider.auth).expect(200);
    expect(body.offers[0]).toMatchObject({ amount: 550, arrivalMinutes: 6 });
  });

  it('decline: the offer goes, that driver is told and no longer sees or can re-offer on the request', async () => {
    const notify = vi.spyOn(app.get(RealtimeGateway), 'notify');
    const rider = await makeUser(app, t.db);
    const other = await makeUser(app, t.db);
    const declined = await driverAt(NEAR);
    const kept = await driverAt(NEAR);
    const id = await newRide(rider.auth);
    const { body: o1 } = await offer(declined.auth, id, 600).expect(200);
    await offer(kept.auth, id, 650).expect(200);

    await http().post(`/rides/${id}/offers/${o1.id}/decline`).set('authorization', other.auth).expect(404); // not their ride
    await http().post(`/rides/${id}/offers/${o1.id}/decline`).set('authorization', rider.auth).expect(200);
    await http().post(`/rides/${id}/offers/${o1.id}/decline`).set('authorization', rider.auth).expect(404); // already
    expect(notify).toHaveBeenCalledWith([declined.id], 'ride.closed', { rideRequestId: id });

    const { body } = await http().get(`/rides/${id}`).set('authorization', rider.auth).expect(200);
    expect(body.offers.map((o: { amount: number }) => o.amount)).toEqual([650]);
    expect((await feed(declined.auth)).map((r) => r.id)).not.toContain(id);
    expect((await feed(kept.auth)).map((r) => r.id)).toContain(id);
    await offer(declined.auth, id, 500).expect(404);
  });

  it('change fare: up or down within the range, open requests only, nearby drivers see it live', async () => {
    const notify = vi.spyOn(app.get(RealtimeGateway), 'notify');
    const rider = await makeUser(app, t.db);
    const d = await driverAt(NEAR);
    const id = await newRide(rider.auth, 400);
    const raise = (auth: string, offeredFare: unknown) =>
      http().put(`/rides/${id}/fare`).set('authorization', auth).send({ offeredFare });

    await raise(rider.auth, 350).expect(400); // below 70% of the suggested 540
    await raise(rider.auth, 820).expect(400); // above 150%
    await raise(rider.auth, 'lots').expect(400);
    await raise((await makeUser(app, t.db)).auth, 900).expect(409); // someone else's request
    const { body } = await raise(rider.auth, 480).expect(200);
    expect(body).toMatchObject({ id, offeredFare: 480 });
    expect(body).not.toHaveProperty('riderId');
    expect(notify).toHaveBeenCalledWith(expect.arrayContaining([d.id]), 'ride.updated', expect.objectContaining({ offeredFare: 480 }));
    expect((await feed(d.auth)).find((r) => r.id === id)?.offeredFare).toBe(480);
    expect((await raise(rider.auth, 475).expect(200)).body).toMatchObject({ offeredFare: 475 }); // -5: lowering is allowed

    await http().post(`/rides/${id}/cancel`).set('authorization', rider.auth).expect(200);
    await raise(rider.auth, 600).expect(409); // not open any more
  });
});
