import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { rideRequests, tripMessages, trips } from '../src/db/schema.js';
import { RealtimeGateway } from '../src/realtime/realtime.gateway.js';
import { createTestApp, makeDriver, makeUser } from './test-app.js';

describe('In-app chat and calls (e2e)', () => {
  let t: Awaited<ReturnType<typeof createTestApp>>;
  let app: INestApplication;
  const http = () => request(app.getHttpServer());

  const trip = async (riderId: string, driverId: string, status: 'in_progress' | 'completed' = 'in_progress') => {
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
        status: 'accepted',
        expiresAt: new Date(),
      })
      .returning();
    const [row] = await t.db
      .insert(trips)
      .values({ rideRequestId: req.id, riderId, driverId, agreedFare: 400, status, endedAt: status === 'completed' ? new Date() : null })
      .returning();
    return row.id;
  };
  const say = (auth: string, id: string, text: unknown) =>
    http().post(`/trips/${id}/messages`).set('authorization', auth).send({ text });
  const read = (auth: string, id: string) => http().get(`/trips/${id}/messages`).set('authorization', auth);

  beforeAll(async () => {
    t = await createTestApp();
    app = t.app;
  });
  afterAll(() => app.close());

  it('chat: only the two people on the trip, live to the other side, stored encrypted', async () => {
    const notify = vi.spyOn(app.get(RealtimeGateway), 'notify');
    const rider = await makeUser(app, t.db);
    const driver = await makeDriver(app, t.db);
    const stranger = await makeUser(app, t.db);
    const id = await trip(rider.id, driver.id);

    const sent = await say(rider.auth, id, '  I am at gate 3  ').expect(201);
    expect(sent.body).toMatchObject({ text: 'I am at gate 3', mine: true });
    expect(notify).toHaveBeenCalledWith([driver.id], 'chat.message', expect.objectContaining({ text: 'I am at gate 3', mine: false, from: 'rider', tripId: id }));
    await say(driver.auth, id, 'Coming, 2 minutes').expect(201);

    const seen = (await read(driver.auth, id).expect(200)).body;
    expect(seen.map((m: { text: string; mine: boolean }) => [m.text, m.mine])).toEqual([
      ['I am at gate 3', false],
      ['Coming, 2 minutes', true],
    ]);
    for (const m of seen) expect(m).not.toHaveProperty('senderId');

    await say(stranger.auth, id, 'hi').expect(404);
    await read(stranger.auth, id).expect(404);
    await say(rider.auth, id, '').expect(400);
    await say(rider.auth, id, 'x'.repeat(501)).expect(400);
    await say(rider.auth, id, 42).expect(400);

    expect(JSON.stringify(await t.db.select().from(tripMessages))).not.toContain('gate 3');
  });

  it('chat after the trip: readable (for a report), but no new messages', async () => {
    const rider = await makeUser(app, t.db);
    const driver = await makeDriver(app, t.db);
    const id = await trip(rider.id, driver.id, 'completed');
    await say(rider.auth, id, 'Left my bag in your car').expect(404);
    expect((await read(rider.auth, id).expect(200)).body).toEqual([]);
  });

  it('calls: a mic-only LiveKit token per side, the other side is rung, hanging up tells them', async () => {
    const notify = vi.spyOn(app.get(RealtimeGateway), 'notify');
    const rider = await makeUser(app, t.db);
    const driver = await makeDriver(app, t.db);
    const stranger = await makeUser(app, t.db);
    const id = await trip(rider.id, driver.id);

    const call = await http().post(`/trips/${id}/call`).set('authorization', driver.auth).expect(200);
    expect(call.body).toEqual({ url: 'wss://livekit.test', room: `call-${id}`, token: `call:call-${id}:driver` });
    expect(notify).toHaveBeenCalledWith([rider.id], 'call.incoming', { tripId: id, from: 'driver' });
    expect(JSON.stringify(call.body)).not.toContain(driver.id); // identity is the side, not the account

    const answer = await http().post(`/trips/${id}/call`).set('authorization', rider.auth).expect(200);
    expect(answer.body.token).toBe(`call:call-${id}:rider`);

    await http().post(`/trips/${id}/call/end`).set('authorization', rider.auth).expect(200);
    expect(notify).toHaveBeenCalledWith([driver.id], 'call.ended', { tripId: id, from: 'rider' });

    await http().post(`/trips/${id}/call`).set('authorization', stranger.auth).expect(404);
    const done = await trip(rider.id, driver.id, 'completed');
    await http().post(`/trips/${done}/call`).set('authorization', rider.auth).expect(404);
  });

  it('trip actions still route as before', async () => {
    const rider = await makeUser(app, t.db);
    const driver = await makeDriver(app, t.db);
    const id = await trip(rider.id, driver.id);
    await http().post(`/trips/${id}/fly`).set('authorization', rider.auth).expect(400);
    await http().post(`/trips/${id}/complete`).set('authorization', driver.auth).expect(200);
  });
});
