import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { feeBills, rideRequests, tripRatings, trips } from '../src/db/schema.js';
import { addDays, shiftDateOf } from '../src/fees/fee-rules.js';
import { createTestApp, makeDriver, makeUser } from './test-app.js';

describe('Driver ranking (e2e)', () => {
  let t: Awaited<ReturnType<typeof createTestApp>>;
  let app: INestApplication;
  const http = () => request(app.getHttpServer());
  const today = shiftDateOf(new Date());

  const trip = async (driverId: string, fare: number, status: 'completed' | 'cancelled' = 'completed') => {
    const rider = await makeUser(app, t.db);
    const [req] = await t.db
      .insert(rideRequests)
      .values({ riderId: rider.id, vehicleType: 'car', pickupLat: 33.72, pickupLng: 73.05, pickupAddress: 'A', dropoffLat: 33.69, dropoffLng: 73.03, dropoffAddress: 'B', offeredFare: fare, status: 'accepted', expiresAt: new Date() })
      .returning();
    const [row] = await t.db
      .insert(trips)
      .values({ rideRequestId: req.id, riderId: rider.id, driverId, agreedFare: fare, status, endedAt: new Date(), cancelledBy: status === 'cancelled' ? driverId : null })
      .returning();
    return { id: row.id, riderId: rider.id };
  };
  const bill = (driverId: string, daysAgo: number, capped: boolean) =>
    t.db.insert(feeBills).values({ driverId, shiftDate: addDays(today, -daysAgo), vehicleType: 'car', earnings: 5000, fee: capped ? 400 : 100, capped, billRef: `FEE-T-${driverId}-${daysAgo}`, status: 'paid' });

  beforeAll(async () => {
    t = await createTestApp();
    app = t.app;
  });
  afterAll(() => app.close());

  it('tier, Behaviour Score, cancel %, rides and the cap streak', async () => {
    const d = await makeDriver(app, t.db);
    const rank = async () => (await http().get('/driver/ranking').set('authorization', d.auth).expect(200)).body;
    expect(await rank()).toEqual({ tier: 'bronze', behaviourScore: null, ratings: 0, cancelRate: null, completedRides: 0, capStreak: 0, feeToday: 0, dailyCap: 400 });

    // 50 completed rides rated 5, 1 cancelled by the driver (2%): silver needs 50 rides, 4.5+, cancels <= 10%.
    for (let i = 0; i < 50; i++) {
      const { id, riderId } = await trip(d.id, 100);
      await t.db.insert(tripRatings).values({ tripId: id, riderId, driverId: d.id, stars: 5 });
    }
    await trip(d.id, 100, 'cancelled');
    // Capped 3 days ago, 2 days ago and yesterday; 4 days ago not: a streak of 3. Today: 50 x 8 = 400, the cap: 4.
    await bill(d.id, 4, false);
    for (const ago of [3, 2, 1]) await bill(d.id, ago, true);
    expect(await rank()).toMatchObject({ tier: 'silver', behaviourScore: 5, ratings: 50, cancelRate: 2, completedRides: 50, capStreak: 4, feeToday: 400 });

    await http().get('/driver/ranking').set('authorization', (await makeUser(app, t.db)).auth).expect(403); // not a driver
  });
});
