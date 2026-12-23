import { randomInt } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { otpChallenges, signInFailures, users } from '../src/db/schema.js';
import { MfaService } from '@nestjs/authentication';
import { createTestApp, firebaseIdToken, makeUser, totp } from './test-app.js';

const DEVICE = 'device-aaaaaaaa';
const PASSWORD = 'correct horse 42';

describe('Phone + password sign-in, terms, email (e2e)', () => {
  let t: Awaited<ReturnType<typeof createTestApp>>;
  let app: INestApplication;
  const http = () => request(app.getHttpServer());
  const newPhone = () => `+923${randomInt(100_000_000, 999_999_999)}`;
  const code = async (phone: string, deviceId = DEVICE) => {
    await t.db.delete(otpChallenges).where(eq(otpChallenges.phone, phone)); // skip the 1-per-minute resend wait
    await http().post('/auth/otp/request').send({ phone, deviceId }).expect(202);
    return t.sms.findLast((s) => s.phone === phone)!.message.match(/\d{6}/)![0];
  };
  const setPassword = (body: object) => http().post('/auth/password/set').send({ deviceId: DEVICE, ...body });
  const signIn = (phone: string, password: string) => http().post('/auth/password').send({ phone, password, deviceId: DEVICE });

  beforeAll(async () => {
    t = await createTestApp();
    app = t.app;
  });
  afterAll(() => app.close());

  it('sign-up: a code, then a password; after that the password alone signs in', async () => {
    const phone = newPhone();
    const sent = await code(phone);
    await setPassword({ phone, code: sent, password: 'short' }).expect(400); // refused before the code is checked
    await setPassword({ phone, code: sent === '000000' ? '111111' : '000000', password: PASSWORD }).expect(401);
    const res = await setPassword({ phone, code: sent, password: PASSWORD }).expect(200);
    await setPassword({ phone, code: sent, password: PASSWORD }).expect(401); // a code works once
    expect(res.body).toMatchObject({ accessToken: expect.any(String), refreshToken: expect.any(String), deviceCheck: 'failed' }); // no integrity token sent

    const [user] = await t.db.select().from(users).where(eq(users.phone, phone));
    expect(user.passwordHash).toMatch(/^\$scrypt\$/); // never the password itself
    expect(user.passwordHash).not.toContain(PASSWORD);

    await signIn(phone, PASSWORD).expect(200);
    await signIn(phone, 'wrong password').expect(401);
    const unknown = await signIn(newPhone(), PASSWORD).expect(401); // same answer as a wrong password
    expect(unknown.body.message).toBe('Wrong phone number or password');
  });

  it('a staff member with an authenticator signs in to the app without it (the dashboard still needs it)', async () => {
    const staff = await makeUser(app, t.db, 'ops');
    const mfa = app.get(MfaService);
    const { secret } = await mfa.enroll(staff.id, staff.phone);
    expect(await mfa.confirm(staff.id, totp(secret))).toBe(true);

    const set = await setPassword({ phone: staff.phone, code: await code(staff.phone), password: PASSWORD }).expect(200);
    const signedIn = await signIn(staff.phone, PASSWORD).expect(200);
    for (const { accessToken } of [set.body, signedIn.body])
      await http().get('/me/profile').set('authorization', `Bearer ${accessToken as string}`).expect(200);
    await http().post('/auth/otp/verify').send({ phone: staff.phone, deviceId: DEVICE, code: await code(staff.phone) }).expect(200);
    await http().post('/auth/token/refresh').send({ refreshToken: signedIn.body.refreshToken }).expect(200);
    // App tokens still never open staff routes.
    await http().get('/admin/driver-applications').set('authorization', `Bearer ${signedIn.body.accessToken as string}`).expect(401);
  });

  it('5 wrong passwords lock the number for 15 minutes, account or not', async () => {
    const phone = newPhone();
    await setPassword({ phone, code: await code(phone), password: PASSWORD }).expect(200);
    for (let i = 0; i < 5; i++) await signIn(phone, `wrong ${i} password`).expect(401);
    await signIn(phone, PASSWORD).expect(429); // even the right one, while locked

    const nobody = newPhone();
    for (let i = 0; i < 5; i++) await signIn(nobody, `wrong ${i} password`).expect(401);
    await signIn(nobody, PASSWORD).expect(429); // a lock doesn't reveal which numbers have accounts

    await t.db.update(signInFailures).set({ lockedUntil: new Date(Date.now() - 1000) }).where(eq(signInFailures.phone, phone));
    await signIn(phone, PASSWORD).expect(200); // lock over; a success clears the count
    await signIn(phone, 'wrong again').expect(401);
    await signIn(phone, PASSWORD).expect(200);
  });

  it('forgot password: a fresh code sets a new one and signs every other device out', async () => {
    const phone = newPhone();
    await setPassword({ phone, code: await code(phone), password: PASSWORD }).expect(200);
    const other = (await http().post('/auth/password').send({ phone, password: PASSWORD, deviceId: 'device-bbbbbbbb' }).expect(200)).body;

    await setPassword({ phone, code: await code(phone), password: 'brand new pass 7' }).expect(200);
    await signIn(phone, PASSWORD).expect(401);
    await signIn(phone, 'brand new pass 7').expect(200);
    await http().post('/auth/token/refresh').send({ refreshToken: other.refreshToken }).expect(401); // signed out
  });

  it('Firebase can prove the phone instead of our SMS, once per token', async () => {
    const phone = newPhone();
    const idToken = firebaseIdToken(phone);
    await setPassword({ idToken, password: PASSWORD }).expect(200);
    await setPassword({ idToken, password: 'another pass 99' }).expect(401); // spent
    await signIn(phone, PASSWORD).expect(200);
  });

  it('terms (current version only) and an optional email on the profile', async () => {
    const phone = newPhone();
    const { accessToken } = (await setPassword({ phone, code: await code(phone), password: PASSWORD }).expect(200)).body;
    const auth = `Bearer ${accessToken}`;

    let me = (await http().get('/me/profile').set('authorization', auth).expect(200)).body;
    expect(me).toMatchObject({ hasPassword: true, termsAccepted: false, currentTerms: '2026-12', email: null });
    await http().put('/me/profile/terms').set('authorization', auth).send({ version: '2025-01' }).expect(400);
    me = (await http().put('/me/profile/terms').set('authorization', auth).send({ version: '2026-12' }).expect(200)).body;
    expect(me).toMatchObject({ termsAccepted: true, termsVersion: '2026-12', termsAcceptedAt: expect.any(String) });

    await http().put('/me/profile').set('authorization', auth).send({ name: 'Sara Khan', email: 'not-an-email' }).expect(400);
    me = (await http().put('/me/profile').set('authorization', auth).send({ name: 'Sara Khan', email: 'Sara@Example.com' }).expect(200)).body;
    expect(me.email).toBe('sara@example.com');
    me = (await http().put('/me/profile').set('authorization', auth).send({ name: 'Sara Khan' }).expect(200)).body;
    expect(me.email).toBe('sara@example.com'); // left out = unchanged
    me = (await http().put('/me/profile').set('authorization', auth).send({ name: 'Sara Khan', email: null }).expect(200)).body;
    expect(me.email).toBeNull();
    expect(me).not.toHaveProperty('passwordHash');
  });
});
