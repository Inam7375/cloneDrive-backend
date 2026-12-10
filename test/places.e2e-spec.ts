import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { savedPlaces } from '../src/db/schema.js';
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
