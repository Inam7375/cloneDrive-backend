import { createHmac, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import request from 'supertest';
import {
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
    const [req] = await db
      .insert(rideRequests)
      .values({
        riderId: rider.id,
        vehicleType: 'car',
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

  it('bills each shift 04:00 to 04:00 by tier, once', async () => {
    const car = await makeDriver(app, db);
    await completedTrip(car.id, 1000, new Date(start.getTime() + 2 * HOUR));
    await completedTrip(car.id, 600, new Date(start.getTime() + 10 * HOUR));
    await completedTrip(car.id, 1000, new Date(end.getTime() - HOUR / 2)); // 03:30: still yesterday's shift
    await completedTrip(car.id, 5000, new Date(end.getTime() + HOUR / 2)); // 04:30: today's shift, not billed yet

    const bike = await makeDriver(app, db, { vehicleType: 'bike' });
    await completedTrip(bike.id, 549, new Date(start.getTime() + HOUR)); // below the bike threshold

    const slowBike = await makeDriver(app, db, { vehicleType: 'bike' });
    await completedTrip(slowBike.id, 700, new Date(start.getTime() + HOUR));

    await run();
    expect(await billsOf(car.id)).toEqual([
      expect.objectContaining({
        shiftDate: yesterday,
        earnings: 2600,
        fee: 370,
        status: 'unpaid',
      }),
    ]);
    expect(await billsOf(bike.id)).toEqual([]);
    expect(await billsOf(slowBike.id)).toEqual([
      expect.objectContaining({ earnings: 700, fee: 90 }),
    ]);

    await run(); // a second run (restart, retry) changes nothing
    expect(await billsOf(car.id)).toHaveLength(1);
  });

  it('alerts each unpaid driver once a day, with the bill number', async () => {
    const driver = await makeDriver(app, db);
    await completedTrip(driver.id, 1500, new Date(start.getTime() + HOUR));
    const before = sms.length;
    await run();
    const [bill] = await billsOf(driver.id);
    const mine = sms
      .slice(before)
      .filter((s) => s.message.includes(bill.billRef));
    expect(mine).toHaveLength(1);
    expect(mine[0].message).toMatch(/PKR 180 .*7 more day/);

    await run();
    expect(
      sms.slice(before).filter((s) => s.message.includes(bill.billRef)),
    ).toHaveLength(1); // same day: no repeat

    const { body } = await http()
      .get('/driver/fees')
      .set('authorization', driver.auth)
      .expect(200);
    expect(body).toMatchObject({
      unpaidTotal: 180,
      blocked: false,
      blocksInDays: 7,
      nextStep: { atEarnings: 1300, fee: 180 },
    });
  });

  it('blocks a driver only after a bill is unpaid for 7 days, and unblocks on payment', async () => {
    const driver = await makeDriver(app, db);
    await completedTrip(driver.id, 2500, new Date(start.getTime() + HOUR));
    await run();
    await http()
      .put('/driver/location')
      .set('authorization', driver.auth)
      .send({ ...NEAR, online: true, integrityToken: deviceOk(app, driver) })
      .expect(200);

    const [bill] = await billsOf(driver.id);
    await db
      .update(feeBills)
      .set({ createdAt: new Date(Date.now() - 6.5 * 24 * HOUR) })
      .where(eq(feeBills.id, bill.id));
    await http()
      .put('/driver/location')
      .set('authorization', driver.auth)
      .send({ ...NEAR, online: true, integrityToken: deviceOk(app, driver) })
      .expect(200); // day 6: still fine

    await db
      .update(feeBills)
      .set({ createdAt: new Date(Date.now() - 7 * 24 * HOUR - 1000) })
      .where(eq(feeBills.id, bill.id));
    await run();
    const [loc] = await db
      .select()
      .from(driverLocations)
      .where(eq(driverLocations.driverId, driver.id));
    expect(loc.online).toBe(false); // the job took them offline
    await http()
      .put('/driver/location')
      .set('authorization', driver.auth)
      .send({ ...NEAR, online: true, integrityToken: deviceOk(app, driver) })
      .expect(403);
    expect(
      (await http().get('/driver/fees').set('authorization', driver.auth)).body,
    ).toMatchObject({ blocked: true });

    const notice = {
      txnId: randomUUID(),
      billRef: bill.billRef,
      amount: 370,
      paidAt: new Date().toISOString(),
    };
    expect((await signedPost(notice).expect(200)).body).toEqual({
      outcome: 'paid',
    });
    await http()
      .put('/driver/location')
      .set('authorization', driver.auth)
      .send({ ...NEAR, online: true, integrityToken: deviceOk(app, driver) })
      .expect(200);
  });

  it('accepts only correctly signed, exact, first-time payment notices', async () => {
    const driver = await makeDriver(app, db);
    await completedTrip(driver.id, 1300, new Date(start.getTime() + HOUR));
    await run();
    const [bill] = await billsOf(driver.id);
    const notice = {
      txnId: randomUUID(),
      billRef: bill.billRef,
      amount: 180,
      paidAt: new Date().toISOString(),
    };

    await http().post('/webhooks/payments').send(notice).expect(401); // unsigned
    await signedPost(notice, 'x'.repeat(64)).expect(401); // wrong secret
    expect(
      (
        await signedPost({
          ...notice,
          txnId: randomUUID(),
          amount: 100,
        }).expect(200)
      ).body.outcome,
    ).toBe('amount_mismatch');
    expect(
      (
        await signedPost({
          ...notice,
          txnId: randomUUID(),
          billRef: 'NOPE',
        }).expect(200)
      ).body.outcome,
    ).toBe('unknown_bill');
    expect((await billsOf(driver.id))[0].status).toBe('unpaid');

    expect((await signedPost(notice).expect(200)).body.outcome).toBe('paid');
    expect((await signedPost(notice).expect(200)).body.outcome).toBe(
      'duplicate',
    );
    expect(
      (await signedPost({ ...notice, txnId: randomUUID() }).expect(200)).body
        .outcome,
    ).toBe('not_unpaid');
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
