import { randomInt } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { otpChallenges } from '../src/db/schema.js';
import { createTestApp } from './test-app.js';

const newPhone = () => `03${randomInt(100_000_000, 999_999_999)}`;
const e164 = (local: string) => `+92${local.slice(1)}`;
const DEVICE = 'device-aaaaaaaa';
const subOf = (jwt: string) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString()).sub as string;

describe('OTP sign-in (e2e)', () => {
  let app: INestApplication;
  let db: Awaited<ReturnType<typeof createTestApp>>['db'];
  let sms: { phone: string; message: string }[];
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    ({ app, db, sms } = await createTestApp());
  });

  afterAll(() => app.close());

  const requestCode = async (phone: string, deviceId = DEVICE) => {
    await http().post('/auth/otp/request').send({ phone, deviceId }).expect(202);
    const last10 = phone.replace(/\D/g, '').slice(-10);
    return sms.findLast((s) => s.phone === `+92${last10}`)!.message.match(/\d{6}/)![0];
  };
  const verify = (phone: string, code: string, deviceId = DEVICE) =>
    http().post('/auth/otp/verify').send({ phone, code, deviceId });
  const wrong = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, '0');

  it('validates input', async () => {
    await http().post('/auth/otp/request').send({ phone: '12345', deviceId: DEVICE }).expect(400);
    await http().post('/auth/otp/request').send({ phone: newPhone(), deviceId: 'x' }).expect(400);
    await http().post('/auth/otp/request').send({ phone: newPhone(), deviceId: DEVICE, extra: 1 }).expect(400);
  });

  it('signs in with the right code once, and never stores the code', async () => {
    const phone = newPhone();
    const code = await requestCode(phone);
    const [row] = await db.select().from(otpChallenges).where(eq(otpChallenges.phone, e164(phone)));
    expect(JSON.stringify(row)).not.toContain(code);

    await verify(phone, wrong(code)).expect(401);
    await verify(phone, code, 'other-device-1').expect(401); // bound to the requesting device
    const ok = await verify(phone, code).expect(200);
    expect(ok.body).toMatchObject({ accessToken: expect.any(String), refreshToken: expect.any(String) });
    await verify(phone, code).expect(401); // single use

    await http().get('/driver/application').set('authorization', `Bearer ${ok.body.accessToken}`).expect(200);
  });

  it('accepts every Pakistani number format as the same account', async () => {
    const local = newPhone();
    const first = await verify(local, await requestCode(local)).expect(200);
    await db.update(otpChallenges).set({ createdAt: new Date(Date.now() - 120_000) }).where(eq(otpChallenges.phone, e164(local)));
    const again = await verify(`+92 ${local.slice(1, 4)}-${local.slice(4)}`, await requestCode(`+92${local.slice(1)}`)).expect(200);
    expect(subOf(again.body.accessToken)).toBe(subOf(first.body.accessToken));
  });

  it('kills a code after 5 wrong guesses', async () => {
    const phone = newPhone();
    const code = await requestCode(phone);
    for (let i = 0; i < 5; i++) await verify(phone, wrong(code)).expect(401);
    await verify(phone, code).expect(401);
  });

  it('refuses an expired code', async () => {
    const phone = newPhone();
    const code = await requestCode(phone);
    await db.update(otpChallenges).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(otpChallenges.phone, e164(phone)));
    await verify(phone, code).expect(401);
  });

  it('limits codes per phone (1 a minute) and per device', async () => {
    const phone = newPhone();
    await requestCode(phone);
    await http().post('/auth/otp/request').send({ phone, deviceId: DEVICE }).expect(429);

    const device = 'device-flooder-1';
    for (let i = 0; i < 10; i++) await requestCode(newPhone(), device);
    await http().post('/auth/otp/request').send({ phone: newPhone(), deviceId: device }).expect(429);
  });

  it('rotates refresh tokens and revokes the session when a spent one is reused', async () => {
    const phone = newPhone();
    const { body: first } = await verify(phone, await requestCode(phone)).expect(200);
    const { body: second } = await http().post('/auth/token/refresh').send({ refreshToken: first.refreshToken }).expect(200);
    expect(second.refreshToken).not.toBe(first.refreshToken);

    await http().post('/auth/token/refresh').send({ refreshToken: first.refreshToken }).expect(401); // stolen-token replay
    await http().post('/auth/token/refresh').send({ refreshToken: second.refreshToken }).expect(401); // whole family dead
  });

  it('lists sessions per device and signs one out', async () => {
    const phone = newPhone();
    const { body: phoneA } = await verify(phone, await requestCode(phone, 'device-phone-a'), 'device-phone-a').expect(200);
    await db.update(otpChallenges).set({ createdAt: new Date(Date.now() - 120_000) }).where(eq(otpChallenges.phone, e164(phone)));
    const { body: phoneB } = await verify(phone, await requestCode(phone, 'device-phone-b'), 'device-phone-b').expect(200);
    const auth = `Bearer ${phoneA.accessToken}`;

    const { body: sessions } = await http().get('/auth/sessions').set('authorization', auth).expect(200);
    expect(sessions.map((s: { deviceId: string }) => s.deviceId).sort()).toEqual(['device-phone-a', 'device-phone-b']);

    const other = newPhone();
    const { body: stranger } = await verify(other, await requestCode(other)).expect(200);
    const target = sessions.find((s: { deviceId: string }) => s.deviceId === 'device-phone-b').sessionId;
    await http().delete(`/auth/sessions/${target}`).set('authorization', `Bearer ${stranger.accessToken}`).expect(404);

    await http().delete(`/auth/sessions/${target}`).set('authorization', auth).expect(204);
    await http().post('/auth/token/refresh').send({ refreshToken: phoneB.refreshToken }).expect(401);
    await http().post('/auth/token/refresh').send({ refreshToken: phoneA.refreshToken }).expect(200);
  });

  it('logs out by revoking the refresh token', async () => {
    const phone = newPhone();
    const { body } = await verify(phone, await requestCode(phone)).expect(200);
    await http().post('/auth/logout').send({ refreshToken: body.refreshToken }).expect(204);
    await http().post('/auth/token/refresh').send({ refreshToken: body.refreshToken }).expect(401);
  });
});
