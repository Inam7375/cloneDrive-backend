import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { GENDER_LOCKED, GENDER_MISMATCH } from '../src/users/profile.js';
import { createTestApp, makeDriver, makeUser } from './test-app.js';

describe('Profile (e2e)', () => {
  let t: Awaited<ReturnType<typeof createTestApp>>;
  let app: INestApplication;
  const http = () => request(app.getHttpServer());
  const put = (auth: string, body: object) => http().put('/me/profile').set('authorization', auth).send(body);
  const application = (auth: string, gender: string) =>
    http()
      .put('/driver/application')
      .set('authorization', auth)
      .send({
        vehicleType: 'bike',
        fullName: 'Ayesha Khan',
        gender,
        cnic: `35201${Math.floor(10_000_000 + Math.random() * 89_999_999)}`,
        licenseNumber: 'ISB-123456',
        vehiclePlate: 'abc-123',
        vehicleMake: 'Honda',
        vehicleModel: 'CD70',
        vehicleColor: 'Red',
        vehicleYear: 2021,
        recordingConsent: true,
      });

  beforeAll(async () => {
    t = await createTestApp();
    app = t.app;
  });
  afterAll(() => app.close());

  it('needs sign-in; starts empty; saves name (any script) and gender', async () => {
    await http().get('/me/profile').expect(401);
    const u = await makeUser(app, t.db);
    const empty = await http().get('/me/profile').set('authorization', u.auth).expect(200);
    expect(empty.body).toEqual({ phone: expect.stringMatching(/^\+923/), name: null, gender: null, photoAt: null, email: null, hasPassword: false, termsVersion: null, termsAcceptedAt: null, showLocationToDrivers: true, lastRole: 'rider', termsAccepted: false, currentTerms: '2026-12' });

    const saved = await put(u.auth, { name: '  عائشہ خان ', gender: 'female' }).expect(200);
    expect(saved.body).toMatchObject({ name: 'عائشہ خان', gender: 'female' });
    await put(u.auth, { name: 'Ayesha Khan' }).expect(200); // name changes freely, gender stays
    expect((await http().get('/me/profile').set('authorization', u.auth)).body).toMatchObject({
      name: 'Ayesha Khan',
      gender: 'female',
    });
  });

  it('rejects bad input', async () => {
    const u = await makeUser(app, t.db);
    for (const body of [
      { name: 'A' },
      { name: 'x'.repeat(61) },
      { name: 'Ali123' },
      { name: '<script>' },
      { name: 'Ali', gender: 'other' },
      { name: 'Ali', phone: '+923001234567' }, // phone isn't editable here
    ])
      await put(u.auth, body).expect(400);
  });

  it('gender is set once; the same value again is fine, a change is refused', async () => {
    const u = await makeUser(app, t.db);
    await put(u.auth, { name: 'Bilal', gender: 'male' }).expect(200);
    await put(u.auth, { name: 'Bilal', gender: 'male' }).expect(200);
    const res = await put(u.auth, { name: 'Bilal', gender: 'female' }).expect(409);
    expect(res.body.message).toBe(GENDER_LOCKED);
  });

  it('driver registration and profile agree on gender', async () => {
    const a = await makeUser(app, t.db);
    await application(a.auth, 'female').expect(200);
    expect((await http().get('/me/profile').set('authorization', a.auth)).body.gender).toBe('female'); // filled in
    await put(a.auth, { name: 'Ayesha', gender: 'male' }).expect(409);

    const b = await makeUser(app, t.db);
    await put(b.auth, { name: 'Ali', gender: 'male' }).expect(200);
    expect((await application(b.auth, 'female').expect(409)).body.message).toBe(GENDER_MISMATCH);

    const d = await makeDriver(app, t.db, { gender: 'male' }); // application exists, profile gender unset
    expect((await put(d.auth, { name: 'Bilal', gender: 'female' }).expect(409)).body.message).toBe(GENDER_MISMATCH);
    await put(d.auth, { name: 'Bilal', gender: 'male' }).expect(200);
  });
});
