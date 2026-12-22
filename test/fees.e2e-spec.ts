import { createHmac, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import request from 'supertest';
import {
  driverApplications,
  auditLog,
  driverLocations,
  feeBills,
  rideRequests,
  trips,
} from '../src/db/schema.js';
import { addDays, shiftDateOf, shiftWindow } from '../src/fees/fee-rules.js';
import { FeesService } from '../src/fees/fees.service.js';
import { createTestApp, makeDriver, makeUser, deviceOk } from './test-app.js';

const HOUR = 3_600_000;
const NEAR = { lat: 33.725, lng: 73.06 };

describe('Daily fees (e2e)', () => {
  let app: INestApplication;
  let db: Awaited<ReturnType<typeof createTestApp>>['db'];
  let sms: { phone: string; message: string }[];
  const http = () => request(app.getHttpServer());
  const yesterday = addDays(shiftDateOf(new Date()), -1);
  const { start, end } = shiftWindow(yesterday);

  beforeAll(async () => {
    ({ app, db, sms } = await createTestApp());
  });

  afterAll(() => app.close());

  const completedTrip = async (
    driverId: string,
    fare: number,
    endedAt: Date,
  ) => {
    const rider = await makeUser(app, db);
    // A trip is matched under the driver's vehicle type; billing uses that type.
    const [driver] = await db.select({ vehicleType: driverApplications.vehicleType }).from(driverApplications).where(eq(driverApplications.userId, driverId));
    const [req] = await db
      .insert(rideRequests)
      .values({
        riderId: rider.id,
        vehicleType: driver?.vehicleType ?? 'car',
        pickupLat: 33.72,
        pickupLng: 73.05,
        pickupAddress: 'A',
        dropoffLat: 33.69,
        dropoffLng: 73.03,
        dropoffAddress: 'B',
        offeredFare: fare,
        status: 'accepted',
        expiresAt: endedAt,
      })
      .returning();
    await db
      .insert(trips)
      .values({
        rideRequestId: req.id,
        riderId: rider.id,
        driverId,
        agreedFare: fare,
        status: 'completed',
        endedAt,
      });
  };
  const billsOf = (driverId: string) =>
    db.select().from(feeBills).where(eq(feeBills.driverId, driverId));
  const run = () => app.get(FeesService).runDaily();
  /** A completed ride in that shift day, billed right away (as the 04:05 job would have done back then). */
  const billOn = async (driverId: string, fare: number, shiftDate: string) => {
    await completedTrip(driverId, fare, new Date(shiftWindow(shiftDate).start.getTime() + HOUR));
    await app.get(FeesService).generateBills(shiftDate);
  };
  const today = shiftDateOf(new Date());
  const signedPost = (
    body: object,
    secret = process.env.PAYMENT_WEBHOOK_SECRET!,
  ) => {
    const raw = JSON.stringify(body);
    return http()
      .post('/webhooks/payments')
      .set('content-type', 'application/json')
      .set(
        'x-signature',
        createHmac('sha256', secret).update(raw).digest('hex'),
      )
      .send(raw);
  };

  it('bills each shift 04:00 to 04:00: 8% of each ride up to the vehicle cap, once', async () => {
    const car = await makeDriver(app, db);
    await completedTrip(car.id, 1000, new Date(start.getTime() + 2 * HOUR)); // 80
    await completedTrip(car.id, 600, new Date(start.getTime() + 10 * HOUR)); // 48
    await completedTrip(car.id, 1000, new Date(end.getTime() - HOUR / 2)); // 80; 03:30 is still yesterday's shift
    await completedTrip(car.id, 5000, new Date(end.getTime() + HOUR / 2)); // 04:30: today's shift, not billed yet

    const bike = await makeDriver(app, db, { vehicleType: 'bike' });
    await completedTrip(bike.id, 549, new Date(start.getTime() + HOUR)); // 43.92 -> 44
    const busyBike = await makeDriver(app, db, { vehicleType: 'bike' });
    await completedTrip(busyBike.id, 1500, new Date(start.getTime() + HOUR));
    await completedTrip(busyBike.id, 1500, new Date(start.getTime() + 2 * HOUR)); // 240 -> bike cap 200
    const rickshaw = await makeDriver(app, db, { vehicleType: 'rickshaw' });
    await completedTrip(rickshaw.id, 5000, new Date(start.getTime() + HOUR)); // 400 -> rickshaw cap 300
    const premium = await makeDriver(app, db, { vehicleType: 'premium' });
    await completedTrip(premium.id, 10_000, new Date(start.getTime() + HOUR)); // 800 -> premium cap 500

    await run();
    expect(await billsOf(car.id)).toEqual([expect.objectContaining({ shiftDate: yesterday, earnings: 2600, fee: 208, status: 'unpaid' })]);
    expect((await billsOf(bike.id))[0]).toMatchObject({ fee: 44 });
    expect((await billsOf(busyBike.id))[0]).toMatchObject({ fee: 200 });
    expect((await billsOf(rickshaw.id))[0]).toMatchObject({ fee: 300 });
    expect((await billsOf(premium.id))[0]).toMatchObject({ fee: 500, vehicleType: 'premium' });

    await run(); // a second run (restart, retry) changes nothing
    expect(await billsOf(car.id)).toHaveLength(1);

    // Today so far: one ride of 5000 = 400, the car cap: the rest of today is free.
    const { body } = await http().get('/driver/fees').set('authorization', car.auth).expect(200);
    expect(body).toMatchObject({ vehicleType: 'car', percent: 8, dailyCap: 400, ridesToday: 1, feeToday: 400, capReached: true, unpaidTotal: 208 });
  });

  it('alerts once a day, only once dues are 2 days old', async () => {
    const fresh = await makeDriver(app, db);
    await billOn(fresh.id, 1000, addDays(today, -1));
    const driver = await makeDriver(app, db);
    await billOn(driver.id, 1000, addDays(today, -2));
    const before = sms.length;
    const mine = () => sms.slice(before).filter((s) => s.phone === driver.phone);
    await run();
    expect(sms.slice(before).filter((s) => s.phone === fresh.phone)).toHaveLength(0); // 1 day old: no reminder yet
    expect(mine()).toHaveLength(1);
    expect(mine()[0].message).toMatch(/PKR 80 for 1 day\(s\)\. Pay in the app.*2 more day/);
    await run();
    expect(mine()).toHaveLength(1); // same day: no repeat

    const { body } = await http().get('/driver/fees').set('authorization', driver.auth).expect(200);
    expect(body).toMatchObject({ unpaidTotal: 80, blocked: false, blocksInDays: 2 });
  });

  it('blocks on the 5th day; an in-app top-up pays every unpaid day and unblocks', async () => {
    const driver = await makeDriver(app, db);
    const online = () =>
      http().put('/driver/location').set('authorization', driver.auth).send({ ...NEAR, online: true, integrityToken: deviceOk(app, driver) });
    await billOn(driver.id, 1250, addDays(today, -3)); // 100, in its 4th day: still fine
    await online().expect(200);

    await billOn(driver.id, 1250, addDays(today, -4)); // 100, its 5th day has started
    await run();
    const [loc] = await db.select().from(driverLocations).where(eq(driverLocations.driverId, driver.id));
    expect(loc.online).toBe(false); // the job took them offline
    await online().expect(403);
    expect((await http().get('/driver/fees').set('authorization', driver.auth)).body).toMatchObject({ blocked: true });

    const topUp = () => http().post('/driver/fees/top-up').set('authorization', driver.auth);
    const stale = (await topUp().expect(201)).body;
    const fresh = (await topUp().expect(201)).body;
    expect(fresh).toEqual({ ref: expect.stringMatching(/^TOP\d{12}$/), amount: 200, days: 2, checkoutUrl: `https://pay.invalid/checkout/${fresh.ref}` });

    const notice = (ref: string) => ({ txnId: randomUUID(), billRef: ref, amount: 200, paidAt: new Date().toISOString() });
    expect((await signedPost({ ...notice(fresh.ref), amount: 199 }).expect(200)).body).toEqual({ outcome: 'amount_mismatch' });
    expect((await signedPost(notice(fresh.ref)).expect(200)).body).toEqual({ outcome: 'paid' });
    expect((await billsOf(driver.id)).map((b) => b.status)).toEqual(['paid', 'paid']);
    await online().expect(200);
    // The older checkout was cancelled when the newer one started: paying it now pays nothing twice.
    expect((await signedPost(notice(stale.ref)).expect(200)).body).toEqual({ outcome: 'not_unpaid' });
    await topUp().expect(409); // nothing owed: no advance payments
  });

  it('accepts only correctly signed, exact, first-time payment notices', async () => {
    const driver = await makeDriver(app, db);
    await completedTrip(driver.id, 1300, new Date(start.getTime() + HOUR));
    await run();
    const [bill] = await billsOf(driver.id);
    const notice = { txnId: randomUUID(), billRef: bill.billRef, amount: 104, paidAt: new Date().toISOString() };

    await http().post('/webhooks/payments').send(notice).expect(401); // unsigned
    await signedPost(notice, 'x'.repeat(64)).expect(401); // wrong secret
    expect((await signedPost({ ...notice, txnId: randomUUID(), amount: 100 }).expect(200)).body.outcome).toBe('amount_mismatch');
    expect((await signedPost({ ...notice, txnId: randomUUID(), billRef: 'NOPE' }).expect(200)).body.outcome).toBe('unknown_bill');
    expect((await billsOf(driver.id))[0].status).toBe('unpaid');

    expect((await signedPost(notice).expect(200)).body.outcome).toBe('paid');
    expect((await signedPost(notice).expect(200)).body.outcome).toBe('duplicate');
    expect((await signedPost({ ...notice, txnId: randomUUID() }).expect(200)).body.outcome).toBe('not_unpaid');
  });

  it('lets staff waive a bill, audit-logged, but not their own', async () => {
    const driver = await makeDriver(app, db);
    await completedTrip(driver.id, 1300, new Date(start.getTime() + HOUR));
    await run();
    const [bill] = await billsOf(driver.id);
    const staff = await makeUser(app, db, 'finance');
    const ops = await makeUser(app, db, 'ops');

    await http()
      .post(`/admin/fee-bills/${bill.id}/waive`)
      .set('authorization', driver.auth)
      .send({ reason: 'Please' })
      .expect(401);
    await http()
      .post(`/admin/fee-bills/${bill.id}/waive`)
      .set(ops.dash) // fees are finance's job (spec 2.6)
      .send({ reason: 'Please' })
      .expect(403);
    await http()
      .post(`/admin/fee-bills/${bill.id}/waive`)
      .set(staff.dash)
      .send({ reason: 'Phone stolen, verified' })
      .expect(200);
    await http()
      .post(`/admin/fee-bills/${bill.id}/waive`)
      .set(staff.dash)
      .send({ reason: 'Phone stolen, verified' })
      .expect(409);

    const audit = await db
      .select()
      .from(auditLog)
      .where(
        and(
          eq(auditLog.actorId, staff.id),
          eq(auditLog.target, `fee_bill:${bill.id}`),
        ),
      );
    expect(audit).toHaveLength(1);
    const { body: waived } = await http()
      .get('/admin/fee-bills?status=waived')
      .set(staff.dash)
      .expect(200);
    expect(waived.map((b: { id: string }) => b.id)).toContain(bill.id);
  });
});
