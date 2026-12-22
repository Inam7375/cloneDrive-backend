import type { INestApplication } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { rideRequests, sosIncidents, trips } from '../src/db/schema.js';
import { RealtimeGateway } from '../src/realtime/realtime.gateway.js';
import { createTestApp, makeDriver, makeUser } from './test-app.js';

type Status = 'driver_assigned' | 'driver_arrived' | 'in_progress' | 'completed';

describe('Cancel reasons, no-show, pressured cancels, rider ratings, "I\'m safe" (e2e)', () => {
  let t: Awaited<ReturnType<typeof createTestApp>>;
  let app: INestApplication;
  const http = () => request(app.getHttpServer());

  const rideRequest = async (riderId: string, status: 'open' | 'accepted' = 'accepted') => {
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
        status,
        expiresAt: new Date(Date.now() + 600_000),
      })
      .returning();
    return req.id;
  };
  const trip = async (riderId: string, driverId: string, status: Status, arrivedAgoMs = 0) => {
    const [row] = await t.db
      .insert(trips)
      .values({
        rideRequestId: await rideRequest(riderId),
        riderId,
        driverId,
        agreedFare: 400,
        status,
        arrivedAt: status === 'driver_arrived' ? new Date(Date.now() - arrivedAgoMs) : null,
        endedAt: status === 'completed' ? new Date() : null,
      })
      .returning();
    return row.id;
  };
  const post = (auth: string, path: string, body?: object) => http().post(path).set('authorization', auth).send(body);
  const tripRow = async (id: string) => (await t.db.select().from(trips).where(eq(trips.id, id)))[0];

  beforeAll(async () => {
    t = await createTestApp();
    app = t.app;
  });
  afterAll(() => app.close());

  it('a trip is cancelled with a reason that fits who cancels, or with none', async () => {
    const notify = vi.spyOn(app.get(RealtimeGateway), 'notify');
    const rider = await makeUser(app, t.db);
    const driver = await makeDriver(app, t.db);

    let id = await trip(rider.id, driver.id, 'driver_assigned');
    await post(rider.auth, `/trips/${id}/cancel`, { reason: 'vehicle_problem' }).expect(400); // a driver's reason
    await post(rider.auth, `/trips/${id}/cancel`, { reason: 'no_show' }).expect(400); // only via no_show
    await post(rider.auth, `/trips/${id}/cancel`, { reason: 'long_wait', note: 'x'.repeat(301) }).expect(400);
    await post(rider.auth, `/trips/${id}/cancel`, { reason: 'long_wait', note: ' 15 min and no car ' }).expect(200);
    expect(await tripRow(id)).toMatchObject({ status: 'cancelled', cancelledBy: rider.id, cancelReason: 'long_wait', cancelNote: '15 min and no car' });
    expect(notify).toHaveBeenCalledWith([rider.id, driver.id], 'trip.updated', expect.objectContaining({ id, cancelledBy: 'rider', cancelReason: 'long_wait' }));
    await post(rider.auth, `/trips/${id}/cancel`, { reason: 'other' }).expect(409); // already cancelled

    id = await trip(rider.id, driver.id, 'driver_arrived');
    await post(driver.auth, `/trips/${id}/cancel`, { reason: 'wrong_pickup' }).expect(400); // a rider's reason
    await post(driver.auth, `/trips/${id}/cancel`, { reason: 'vehicle_problem' }).expect(200);
    expect(await tripRow(id)).toMatchObject({ cancelledBy: driver.id, cancelReason: 'vehicle_problem', cancelNote: null });

    id = await trip(rider.id, driver.id, 'driver_assigned');
    await post(driver.auth, `/trips/${id}/cancel`).expect(200); // older apps send no body
    expect((await tripRow(id)).cancelReason).toBeNull();

    const history = await http().get('/trips/history?as=rider').set('authorization', rider.auth).expect(200);
    expect(history.body.trips.map((x: { cancelReason: string | null }) => x.cancelReason)).toEqual([null, 'vehicle_problem', 'long_wait']);
  });

  it('a ride request is cancelled with an optional reason', async () => {
    const rider = await makeUser(app, t.db);
    const id = await rideRequest(rider.id, 'open');
    await post(rider.auth, `/rides/${id}/cancel`, { reason: 'long_wait' }).expect(400); // not a request reason
    await post(rider.auth, `/rides/${id}/cancel`, { reason: 'fare_wrong', note: 'Too high' }).expect(200);
    const [row] = await t.db.select().from(rideRequests).where(eq(rideRequests.id, id));
    expect(row).toMatchObject({ status: 'cancelled', cancelReason: 'fare_wrong', cancelNote: 'Too high' });
  });

  it('no-show: the driver, after 5 minutes at pickup; it counts as the rider cancelling', async () => {
    const rider = await makeUser(app, t.db);
    const driver = await makeDriver(app, t.db);

    let id = await trip(rider.id, driver.id, 'driver_assigned');
    await post(driver.auth, `/trips/${id}/no_show`).expect(409); // not arrived yet
    await post(driver.auth, `/trips/${id}/cancel`).expect(200);

    id = await trip(rider.id, driver.id, 'driver_arrived', 4 * 60_000);
    const early = await post(driver.auth, `/trips/${id}/no_show`).expect(409);
    expect(early.body.message).toBe('Wait 5 minutes at pickup before reporting a no-show');
    await post(rider.auth, `/trips/${id}/no_show`).expect(403);

    await t.db.update(trips).set({ arrivedAt: new Date(Date.now() - 5 * 60_000 - 1000) }).where(eq(trips.id, id));
    await post(driver.auth, `/trips/${id}/no_show`).expect(200);
    expect(await tripRow(id)).toMatchObject({ status: 'cancelled', cancelledBy: rider.id, cancelReason: 'no_show' });
    await post(driver.auth, `/trips/${id}/no_show`).expect(409);

    // Cancel rates: the driver cancelled 1 of 2, the rider (no-show) 1 of 2. A trip in progress doesn't count.
    await trip(rider.id, driver.id, 'in_progress');
    const asDriver = await http().get('/trips/current').set('authorization', driver.auth).expect(200);
    expect(asDriver.body.trip.rider.rating).toEqual({ average: null, count: 0, cancelRate: 50 });
    expect(asDriver.body.trip.driver.rating.cancelRate).toBe(50);
    const asRider = await http().get('/trips/current').set('authorization', rider.auth).expect(200);
    expect(asRider.body.trip).not.toHaveProperty('rider'); // a rider never sees their own score here
  });

  it('the driver rates the rider once; drivers see the average, nobody sees who gave what', async () => {
    const rider = await makeUser(app, t.db);
    const driver = await makeDriver(app, t.db);
    const other = await makeDriver(app, t.db);
    const a = await trip(rider.id, driver.id, 'completed');
    const b = await trip(rider.id, other.id, 'completed');

    await post(driver.auth, `/trips/${a}/rating`, { stars: 5, comment: 'Punctual' }).expect(200);
    await post(driver.auth, `/trips/${a}/rating`, { stars: 1 }).expect(409);
    await post(other.auth, `/trips/${a}/rating`, { stars: 1 }).expect(404); // not their trip
    await post(other.auth, `/trips/${b}/rating`, { stars: 4 }).expect(200);
    await post(rider.auth, `/trips/${a}/rating`, { stars: 3 }).expect(200); // the rider's rating of the driver is separate

    await trip(rider.id, driver.id, 'in_progress');
    const res = await http().get('/trips/current').set('authorization', driver.auth).expect(200);
    expect(res.body.trip.rider).toEqual({ firstName: null, rating: { average: 4.5, count: 2, cancelRate: 0 } });
    expect(res.body.trip.driver.rating).toMatchObject({ average: 3, count: 1 });
  });

  it('"Were you pressured to cancel?" is a one-tap report on a cancelled trip', async () => {
    const rider = await makeUser(app, t.db);
    const driver = await makeDriver(app, t.db);
    const done = await trip(rider.id, driver.id, 'completed');
    await post(rider.auth, `/trips/${done}/report`, { category: 'pressured_to_cancel' }).expect(409);

    const id = await trip(rider.id, driver.id, 'driver_assigned');
    await post(rider.auth, `/trips/${id}/cancel`, { reason: 'other' }).expect(200);
    await post(rider.auth, `/trips/${id}/report`, { category: 'other' }).expect(400); // other reports still need details
    await post(rider.auth, `/trips/${id}/report`, { category: 'pressured_to_cancel' }).expect(201);
    await post(driver.auth, `/trips/${id}/report`, { category: 'pressured_to_cancel', details: 'Rider asked me to cancel' }).expect(201);
  });

  it('"I\'m safe" flags the incident for the Safety Desk but keeps it open', async () => {
    const staff = vi.spyOn(app.get(RealtimeGateway), 'notifyStaff');
    const rider = await makeUser(app, t.db);
    const driver = await makeDriver(app, t.db);
    const id = await trip(rider.id, driver.id, 'in_progress');
    const sos = await post(rider.auth, '/sos', { tripId: id, lat: 33.7, lng: 73.05 }).expect(201);
    const incident = sos.body.id as string;

    await post(driver.auth, `/sos/${incident}/safe`).expect(404); // only who pressed SOS
    const first = await post(rider.auth, `/sos/${incident}/safe`).expect(200);
    expect(first.body).toEqual({ status: 'open', safeAt: expect.any(String) });
    const again = await post(rider.auth, `/sos/${incident}/safe`).expect(200);
    expect(again.body.safeAt).toBe(first.body.safeAt); // the first tap's time stays
    expect(staff).toHaveBeenCalledWith('sos.safe', { id: incident, safeAt: expect.any(Date) });

    const [row] = await t.db.select().from(sosIncidents).where(eq(sosIncidents.id, incident));
    expect(row.status).toBe('open');
    await t.db.update(sosIncidents).set({ status: 'closed', closedAt: new Date() }).where(eq(sosIncidents.id, incident));
    await post(rider.auth, `/sos/${incident}/safe`).expect(404); // closed by staff
  });
});
