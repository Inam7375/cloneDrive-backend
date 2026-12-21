import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { rideRequests, savedPlaces } from '../src/db/schema.js';
import { createTestApp, makeUser } from './test-app.js';

const HOME = { kind: 'home', name: 'Home', address: 'House 5, Street 12, F-7/2', lat: 33.72, lng: 73.05 };
const WORK = { kind: 'work', name: 'Office', address: 'Blue Area', lat: 33.71, lng: 73.06 };
const GYM = { kind: 'other', name: 'Gym', address: '', lat: 33.69, lng: 73.03 };

describe('Saved places (e2e)', () => {
  let t: Awaited<ReturnType<typeof createTestApp>>;
  let app: INestApplication;
  const http = () => request(app.getHttpServer());
  const put = (auth: string, places: object[]) => http().put('/me/places').set('authorization', auth).send({ places });
  const get = (auth: string) => http().get('/me/places').set('authorization', auth);

  beforeAll(async () => {
    t = await createTestApp();
    app = t.app;
  });
  afterAll(() => app.close());

  it('saves and returns the list in order; each user sees only their own', async () => {
    await http().get('/me/places').expect(401);
    const a = await makeUser(app, t.db);
    const b = await makeUser(app, t.db);
    expect((await get(a.auth).expect(200)).body).toEqual([]);
    expect((await put(a.auth, [WORK, HOME, GYM]).expect(200)).body).toEqual([WORK, HOME, GYM]);
    expect((await get(a.auth)).body).toEqual([WORK, HOME, GYM]);
    expect((await get(b.auth)).body).toEqual([]);

    expect((await put(a.auth, [HOME]).expect(200)).body).toEqual([HOME]); // replaces, so delete = leave out
    expect((await put(a.auth, []).expect(200)).body).toEqual([]);
  });

  it('stores name, address and coordinates encrypted', async () => {
    const u = await makeUser(app, t.db);
    await put(u.auth, [HOME]).expect(200);
    const raw = JSON.stringify(await t.db.select().from(savedPlaces));
    expect(raw).not.toContain('F-7/2');
    expect(raw).not.toContain('33.72');
    expect(raw).toContain('"kind":"home"');
  });

  it('recent: the last 5 different pickups and drop-offs from their own requests, newest first', async () => {
    const me = await makeUser(app, t.db);
    const other = await makeUser(app, t.db);
    const ask = (riderId: string, from: string, to: string, minutesAgo: number) =>
      t.db.insert(rideRequests).values({
        riderId,
        vehicleType: 'car',
        pickupLat: 33.72,
        pickupLng: 73.05,
        pickupAddress: from,
        dropoffLat: 33.69,
        dropoffLng: 73.03,
        dropoffAddress: to,
        offeredFare: 400,
        status: 'cancelled',
        expiresAt: new Date(),
        createdAt: new Date(Date.now() - minutesAgo * 60_000),
      });
    await ask(me.id, 'Home', 'Office', 50);
    await ask(me.id, 'Office', 'Home', 40);
    await ask(me.id, 'Home', 'Gym', 30);
    await ask(me.id, 'Home', 'Airport', 20);
    await ask(me.id, 'Home', 'Mall', 10);
    await ask(other.id, 'Secret', 'Elsewhere', 1);
    const { body } = await http().get('/me/places/recent').set('authorization', me.auth).expect(200);
    expect(body.map((p: { address: string }) => p.address)).toEqual(['Mall', 'Home', 'Airport', 'Gym', 'Office']);
    expect(body[0]).toEqual({ address: 'Mall', lat: 33.69, lng: 73.03 });
  });

  it('rejects bad lists', async () => {
    const u = await makeUser(app, t.db);
    for (const places of [
      [HOME, { ...HOME, name: 'Other home' }], // two homes
      [WORK, WORK],
      Array.from({ length: 11 }, () => GYM),
      [{ ...GYM, name: '' }],
      [{ ...GYM, name: 'x'.repeat(41) }],
      [{ ...GYM, lat: 91 }],
      [{ ...GYM, kind: 'school' }],
      [{ ...GYM, userId: u.id }],
    ])
      await put(u.auth, places).expect(400);
    await http().put('/me/places').set('authorization', u.auth).send([HOME]).expect(400); // must be {places}
  });
});
