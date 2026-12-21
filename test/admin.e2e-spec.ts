import type { INestApplication } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { randomInt } from 'node:crypto';
import request from 'supertest';
import { auditLog, driverApplications, driverLocations, feeBills, paymentEvents, rideRequests, trips, users } from '../src/db/schema.js';
import { FeesService } from '../src/fees/fees.service.js';
import { createTestApp, dashboardHeaders, deviceOk, makeDriver, makeUser } from './test-app.js';

const DAY = 86_400_000;

describe('Staff screens: ops and finance (e2e)', () => {
  let t: Awaited<ReturnType<typeof createTestApp>>;
  let app: INestApplication;
  const http = () => request(app.getHttpServer());
  const auditOf = async (actorId: string) => t.db.select().from(auditLog).where(eq(auditLog.actorId, actorId));

  async function trip(riderId: string, driverId: string, status: 'completed' | 'in_progress' = 'completed') {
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
      .values({ rideRequestId: req.id, riderId, driverId, agreedFare: 450, status, endedAt: status === 'completed' ? new Date() : null })
      .returning();
    return row.id;
  }

  beforeAll(async () => {
    t = await createTestApp();
    app = t.app;
  });
  afterAll(() => app.close());

  it('ops: find trips by phone, open one (chat, report, rating; logged), close the report', async () => {
    const ops = await makeUser(app, t.db, 'ops');
    const finance = await makeUser(app, t.db, 'finance');
    const rider = await makeUser(app, t.db);
    const driver = await makeDriver(app, t.db);
    const id = await trip(rider.id, driver.id, 'in_progress');
    await http().post(`/trips/${id}/messages`).set('authorization', rider.auth).send({ text: 'Please drive slower' }).expect(201);
    await t.db.update(trips).set({ status: 'completed', endedAt: new Date() }).where(eq(trips.id, id));
    await http()
      .post(`/trips/${id}/report`)
      .set('authorization', rider.auth)
      .send({ category: 'unsafe_driving', details: 'He was on his phone the whole way' })
      .expect(201);

    await http().get('/admin/trips').set(finance.dash).expect(403); // not finance's screen
    const list = await http().get('/admin/trips').query({ phone: rider.phone.replace('+92', '0') }).set(ops.dash).expect(200);
    expect(list.body).toEqual([expect.objectContaining({ id, status: 'completed', fare: 450, pickupAddress: 'F-7 Markaz' })]);
    expect(JSON.stringify(list.body)).not.toContain(rider.phone); // no phones in the list
    expect((await http().get('/admin/trips').query({ phone: '03000000000' }).set(ops.dash).expect(200)).body).toEqual([]);

    const detail = await http().get(`/admin/trips/${id}`).set(ops.dash).expect(200);
    expect(detail.body).toMatchObject({
      rider: { phone: rider.phone },
      driver: { phone: expect.any(String), plate: 'LEA-1234' },
      messages: [{ from: 'rider', text: 'Please drive slower' }],
      reports: [{ by: 'rider', category: 'unsafe_driving', status: 'open' }],
    });

    const queue = await http().get('/admin/reports').set(ops.dash).expect(200);
    const report = queue.body.find((r: { tripId: string }) => r.tripId === id);
    expect(report).toMatchObject({ by: 'rider', category: 'unsafe_driving', status: 'open' });
    await http().post(`/admin/reports/${report.id}/close`).set(ops.dash).send({ resolution: 'x' }).expect(400);
    await http().post(`/admin/reports/${report.id}/close`).set(ops.dash).send({ resolution: 'Warned the driver by phone' }).expect(200);
    await http().post(`/admin/reports/${report.id}/close`).set(ops.dash).send({ resolution: 'Again' }).expect(409);
    const closed = await http().get('/admin/reports?status=closed').set(ops.dash).expect(200);
    expect(closed.body.find((r: { id: string }) => r.id === report.id)).toMatchObject({ resolution: 'Warned the driver by phone' });

    expect((await auditOf(ops.id)).map((a) => [a.action, a.details])).toEqual(
      expect.arrayContaining([
        ['trip.viewed', null],
        ['report.closed', 'Warned the driver by phone'],
      ]),
    );
  });

  it('ops: suspend takes the driver offline and off requests; unsuspend lifts it; never on yourself', async () => {
    const ops = await makeUser(app, t.db, 'ops');
    const driver = await makeDriver(app, t.db);
    await t.db.insert(driverLocations).values({ driverId: driver.id, lat: 33.72, lng: 73.05, online: true });

    await http().post(`/admin/drivers/${driver.id}/suspend`).set(ops.dash).send({ reason: 'no' }).expect(400);
    await http().post(`/admin/drivers/${driver.id}/suspend`).set(ops.dash).send({ reason: 'Three harassment reports' }).expect(200);
    const [loc] = await t.db.select().from(driverLocations).where(eq(driverLocations.driverId, driver.id));
    expect(loc.online).toBe(false);
    await http()
      .put('/driver/location')
      .set('authorization', driver.auth)
      .send({ lat: 33.72, lng: 73.05, online: true, integrityToken: deviceOk(app, driver) })
      .expect(403);
    const [app1] = await t.db.select().from(driverApplications).where(eq(driverApplications.userId, driver.id));
    expect(app1.suspendedReason).toBe('staff: Three harassment reports');

    await http().post(`/admin/drivers/${driver.id}/unsuspend`).set(ops.dash).send({ reason: 'Reviewed the trips, cleared' }).expect(200);
    await http().post(`/admin/drivers/${driver.id}/unsuspend`).set(ops.dash).send({ reason: 'Reviewed the trips, cleared' }).expect(409);
    await http()
      .put('/driver/location')
      .set('authorization', driver.auth)
      .send({ lat: 33.72, lng: 73.05, online: true, integrityToken: deviceOk(app, driver) })
      .expect(200);

    // a staff member who also drives can't suspend or unsuspend themselves
    const opsDriver = await makeDriver(app, t.db);
    await t.db.update(users).set({ role: 'ops' }).where(eq(users.id, opsDriver.id));
    const own = await dashboardHeaders(app, opsDriver.id);
    await http().post(`/admin/drivers/${opsDriver.id}/suspend`).set(own).send({ reason: 'Suspend myself' }).expect(403);

    const actions = (await auditOf(ops.id)).filter((a) => a.target === `driver:${driver.id}`).map((a) => [a.action, a.details]);
    expect(actions).toEqual([
      ['driver.suspended', 'Three harassment reports'],
      ['driver.unsuspended', 'Reviewed the trips, cleared'],
    ]);
  });

  it('finance: bills with block dates; extend one (unblocks, audit-logged); payments; revenue by day', async () => {
    const finance = await makeUser(app, t.db, 'finance');
    const ops = await makeUser(app, t.db, 'ops');
    const driver = await makeDriver(app, t.db);
    const ref = `DEV${randomInt(1e11, 9e11)}`;
    const [bill] = await t.db
      .insert(feeBills)
      .values({ driverId: driver.id, shiftDate: '2026-11-01', vehicleType: 'car', earnings: 1400, fee: 180, billRef: ref, createdAt: new Date(Date.now() - 8 * DAY) })
      .returning();
    const fees = app.get(FeesService);
    expect(await fees.isBlocked(driver.id)).toBe(true);

    await http().get('/admin/fee-bills').set(ops.dash).expect(403);
    const listed = await http().get('/admin/fee-bills').query({ phone: driver.phone }).set(finance.dash).expect(200);
    expect(listed.body).toEqual([expect.objectContaining({ id: bill.id, driverName: 'Bilal Test', blocking: true })]);

    const until = new Date(Date.now() + 3 * DAY).toISOString();
    const extend = (body: object) => http().post(`/admin/fee-bills/${bill.id}/extend`).set(finance.dash).send(body);
    await extend({ until: new Date(Date.now() + 40 * DAY).toISOString(), reason: 'Hospital stay' }).expect(400); // > 30 days
    await extend({ until: new Date(Date.now() - DAY).toISOString(), reason: 'Hospital stay' }).expect(400); // in the past
    await extend({ until, reason: 'Hospital stay, will pay Friday' }).expect(200);
    await extend({ until: new Date(Date.now() + DAY).toISOString(), reason: 'Shorter by mistake' }).expect(400); // earlier than now set
    expect(await fees.isBlocked(driver.id)).toBe(false);
    expect((await http().get('/driver/fees').set('authorization', driver.auth)).body).toMatchObject({ blocked: false, blocksInDays: 3 });
    const audit = (await auditOf(finance.id)).find((a) => a.action === 'fee_bill.extended');
    expect(audit?.details).toBe(`to ${until}: Hospital stay, will pay Friday`);

    await t.db.insert(paymentEvents).values({ provider: 'generic', providerTxnId: `tx-${ref}`, billRef: ref, amount: 170, outcome: 'amount_mismatch', payload: { secret: 'payer data' } });
    const payments = await http().get('/admin/payments').query({ billRef: ref }).set(finance.dash).expect(200);
    expect(payments.body).toEqual([expect.objectContaining({ billRef: ref, amount: 170, outcome: 'amount_mismatch' })]);
    expect(JSON.stringify(payments.body)).not.toContain('payer data');

    const biker = await makeDriver(app, t.db, { vehicleType: 'bike' });
    await t.db.insert(feeBills).values([
      { driverId: driver.id, shiftDate: '2026-11-02', vehicleType: 'car', earnings: 2600, fee: 370, billRef: `${ref}a`, status: 'paid' },
      { driverId: biker.id, shiftDate: '2026-11-02', vehicleType: 'bike', earnings: 600, fee: 90, billRef: `${ref}b`, status: 'waived' },
    ]);
    const revenue = await http().get('/admin/revenue').query({ from: '2026-11-01', to: '2026-11-02' }).set(finance.dash).expect(200);
    expect(revenue.body).toEqual([
      { shiftDate: '2026-11-01', vehicleType: 'car', bills: 1, billed: 180, paid: 0, waived: 0, unpaid: 180 },
      { shiftDate: '2026-11-02', vehicleType: 'bike', bills: 1, billed: 90, paid: 0, waived: 90, unpaid: 0 }, // types in size order
      { shiftDate: '2026-11-02', vehicleType: 'car', bills: 1, billed: 370, paid: 370, waived: 0, unpaid: 0 },
    ]);
    await http().get('/admin/revenue').query({ from: '2026-01-01', to: '2026-11-02' }).set(finance.dash).expect(400); // > 92 days
  });
});
