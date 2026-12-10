import type { INestApplication } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { FieldCipher } from '../src/common/field-cipher.js';
import { driverApplications, pushTokens } from '../src/db/schema.js';
import { RealtimeGateway } from '../src/realtime/realtime.gateway.js';
import { createTestApp, makeDriver, makeUser } from './test-app.js';

describe('Push notifications (e2e)', () => {
  let t: Awaited<ReturnType<typeof createTestApp>>;
  let app: INestApplication;
  const http = () => request(app.getHttpServer());
  const token = (name: string) => `${name}-${'x'.repeat(30)}`;
  const register = (auth: string, tok: string) =>
    http().put('/me/push-token').set('authorization', auth).send({ token: tok });
  const notify = (ids: string[], event: string, payload: unknown) => app.get(RealtimeGateway).notify(ids, event, payload);
  const tokensOf = async (userId: string) =>
    (await t.db.select().from(pushTokens).where(eq(pushTokens.userId, userId))).map((r) => r.token).sort();

  beforeAll(async () => {
    t = await createTestApp();
    app = t.app;
  });
  afterAll(() => app.close());
  beforeEach(() => void (t.pushes.length = 0));

  it('needs a signed-in user and a well-formed token', async () => {
    await http().put('/me/push-token').send({ token: token('a') }).expect(401);
    const u = await makeUser(app, t.db);
    await register(u.auth, 'short').expect(400);
    await register(u.auth, `${token('a')} <script>`).expect(400);
    await http().put('/me/push-token').set('authorization', u.auth).send({ token: token('a'), extra: 1 }).expect(400);
  });

  it('sends listed events to the user’s phones, with no personal details on the lock screen', async () => {
    const rider = await makeUser(app, t.db);
    await register(rider.auth, token('rider-phone')).expect(204);
    notify([rider.id], 'ride.offer', { amount: 450, driver: { firstName: 'Bilal' } });
    await vi.waitFor(() => expect(t.pushes).toHaveLength(1));
    expect(t.pushes[0]).toEqual({
      token: token('rider-phone'),
      message: { title: 'New fare offer', body: 'A driver offered PKR 450', event: 'ride.offer', ttlSeconds: 60 },
    });
    expect(JSON.stringify(t.pushes[0])).not.toContain('Bilal');

    notify([rider.id], 'ride.closed', {}); // not a phone notification
    notify([rider.id], 'trip.updated', { status: 'in_progress' }); // only arrival / cancel are
    notify([rider.id], 'trip.updated', { status: 'driver_arrived' });
    await vi.waitFor(() => expect(t.pushes).toHaveLength(2));
    expect(t.pushes[1].message.title).toBe('Your driver has arrived');
  });

  it('ride requests use the loud ride_requests channel; other events the default', async () => {
    const driver = await makeUser(app, t.db);
    await register(driver.auth, token('loud')).expect(204);
    notify([driver.id], 'ride.requested', { offeredFare: 600, pickup: { address: 'House 5, F-7' } });
    notify([driver.id], 'fees.paid', {});
    await vi.waitFor(() => expect(t.pushes).toHaveLength(2));
    const byEvent = Object.fromEntries(t.pushes.map((p) => [p.message.event, p.message]));
    expect(byEvent['ride.requested']).toMatchObject({ body: 'PKR 600 offered near you', channel: 'ride_requests' });
    expect(JSON.stringify(byEvent['ride.requested'])).not.toContain('F-7');
    expect(byEvent['fees.paid'].channel).toBeUndefined();
  });

  it('tells the driver when staff approve the application', async () => {
    const driver = await makeDriver(app, t.db);
    await t.db.update(driverApplications).set({ status: 'submitted', cnicEncrypted: app.get(FieldCipher).encrypt('3520112345671') }).where(eq(driverApplications.userId, driver.id));
    await register(driver.auth, token('driver-phone')).expect(204);
    const staff = await makeUser(app, t.db, 'ops');
    await http().post(`/admin/driver-applications/${driver.id}/approve`).set('authorization', staff.auth).expect(200);
    await vi.waitFor(() => expect(t.pushes.map((p) => p.message.event)).toEqual(['driver.approved']));
  });

  it('moves a token to whoever signs in on the phone next', async () => {
    const a = await makeUser(app, t.db);
    const b = await makeUser(app, t.db);
    await register(a.auth, token('shared')).expect(204);
    await register(b.auth, token('shared')).expect(204);
    expect(await tokensOf(a.id)).toEqual([]);
    expect(await tokensOf(b.id)).toEqual([token('shared')]);
  });

  it('only the owner can remove a token', async () => {
    const a = await makeUser(app, t.db);
    const b = await makeUser(app, t.db);
    await register(a.auth, token('mine')).expect(204);
    await http().delete('/me/push-token').set('authorization', b.auth).send({ token: token('mine') }).expect(204);
    expect(await tokensOf(a.id)).toEqual([token('mine')]);
    await http().delete('/me/push-token').set('authorization', a.auth).send({ token: token('mine') }).expect(204);
    expect(await tokensOf(a.id)).toEqual([]);
  });

  it('keeps the 5 newest phones per user', async () => {
    const u = await makeUser(app, t.db);
    for (let i = 0; i < 7; i++) await register(u.auth, token(`p${i}`)).expect(204);
    expect(await tokensOf(u.id)).toEqual([2, 3, 4, 5, 6].map((i) => token(`p${i}`)));
  });

  it('forgets dead tokens and survives FCM being down', async () => {
    const u = await makeUser(app, t.db);
    await register(u.auth, token('stale')).expect(204);
    await register(u.auth, token('down')).expect(204);
    await register(u.auth, token('ok')).expect(204);
    notify([u.id], 'fees.paid', {});
    await vi.waitFor(async () => expect(await tokensOf(u.id)).toEqual([token('down'), token('ok')]));
    expect(t.pushes.map((p) => p.token)).toEqual([token('ok')]);
  });
});
