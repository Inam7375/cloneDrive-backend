import { generateKeyPairSync, createSign, randomInt } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { users } from '../src/db/schema.js';
import { createTestApp, firebaseIdToken } from './test-app.js';

const DEVICE = 'device-firebase-1';
const newPhone = () => `+923${randomInt(100_000_000, 999_999_999)}`;
const ago = (seconds: number) => Math.floor(Date.now() / 1000) - seconds;

describe('Firebase phone sign-in (e2e)', () => {
  let app: INestApplication;
  let db: Awaited<ReturnType<typeof createTestApp>>['db'];
  let sms: { phone: string }[];
  const http = () => request(app.getHttpServer());
  const signIn = (idToken: string, deviceId = DEVICE) => http().post('/auth/firebase').send({ idToken, deviceId });

  beforeAll(async () => {
    ({ app, db, sms } = await createTestApp());
  });
  afterAll(() => app.close());

  it('start gives an integrity nonce and sends no SMS', async () => {
    const before = sms.length;
    const res = await http().post('/auth/firebase/start').send({ phone: '0300 1234567', deviceId: DEVICE }).expect(200);
    expect(res.body.integrityNonce).toEqual(expect.any(String));
    expect(sms.length).toBe(before);
    await http().post('/auth/firebase/start').send({ phone: '12345', deviceId: DEVICE }).expect(400);
  });

  it('signs in (creating the account once) and the tokens work', async () => {
    const phone = newPhone();
    const first = await signIn(firebaseIdToken(phone)).expect(200);
    expect(first.body).toMatchObject({ accessToken: expect.any(String), refreshToken: expect.any(String), deviceCheck: 'failed' });
    await http().get('/me/profile').set('Authorization', `Bearer ${first.body.accessToken}`).expect(200, { phone, name: null, gender: null, photoAt: null, email: null, hasPassword: false, termsVersion: null, termsAcceptedAt: null, showLocationToDrivers: true, lastRole: 'rider', termsAccepted: false, currentTerms: '2026-12' });
    // A second sign-in (new SMS, new token) reaches the same account.
    await signIn(firebaseIdToken(phone, { iat: ago(1) })).expect(200);
    expect(await db.select().from(users).where(eq(users.phone, phone))).toHaveLength(1);
  });

  it('runs the device check bound to the number from the token', async () => {
    const phone = newPhone();
    const { body } = await http().post('/auth/firebase/start').send({ phone, deviceId: DEVICE }).expect(200);
    const res = await http()
      .post('/auth/firebase')
      .send({ idToken: firebaseIdToken(phone), deviceId: DEVICE, integrityToken: 'invalid' })
      .expect(200);
    expect(res.body.deviceCheck).toBe('failed'); // Google rejected the token: warned, not blocked
    expect(body.integrityNonce).toBeTruthy();
  });

  it('accepts each Firebase token once', async () => {
    const token = firebaseIdToken(newPhone());
    await signIn(token).expect(200);
    await signIn(token).expect(401);
    await signIn(token, 'device-firebase-2').expect(401);
  });

  it('refuses tokens Firebase did not issue for this project, for a phone sign-in, just now', async () => {
    const phone = newPhone();
    const refused = [
      firebaseIdToken(phone, { aud: 'another-project' }),
      firebaseIdToken(phone, { iss: 'https://securetoken.google.com/another-project' }),
      firebaseIdToken(phone, { exp: ago(60) }),
      firebaseIdToken(phone, { auth_time: ago(6 * 60) }), // SMS typed 6 minutes ago, token refreshed since
      firebaseIdToken(phone, { firebase: { sign_in_provider: 'anonymous' } }),
      firebaseIdToken(phone, { firebase: { sign_in_provider: 'password' } }),
      firebaseIdToken(phone, { auth_time: undefined }),
      firebaseIdToken(phone, {}, { alg: 'HS256' }),
      firebaseIdToken(phone).slice(0, -4) + 'AAAA', // signature tampered
      'not-a-jwt',
    ];
    for (const token of refused) await signIn(token).expect(401);
    // Signed by a key that isn't Firebase's
    const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const [h, p] = firebaseIdToken(phone).split('.');
    const forged = `${h}.${p}.${createSign('RSA-SHA256').update(`${h}.${p}`).sign(other.privateKey).toString('base64url')}`;
    await signIn(forged).expect(401);
    expect(await db.select().from(users).where(eq(users.phone, phone))).toHaveLength(0);
  });

  it('only lets Pakistani mobile numbers in', async () => {
    await signIn(firebaseIdToken('+14155550123')).expect(401);
    await signIn(firebaseIdToken('+924235551234')).expect(401); // Pakistani landline
  });

  it('validates the body', async () => {
    await signIn('x'.repeat(5000)).expect(400);
    await http().post('/auth/firebase').send({ idToken: firebaseIdToken(newPhone()), deviceId: 'x' }).expect(400);
    await http().post('/auth/firebase').send({ idToken: firebaseIdToken(newPhone()), deviceId: DEVICE, phone: '+923001234567' }).expect(400);
  });
});
