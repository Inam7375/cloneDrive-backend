import type { INestApplication } from '@nestjs/common';
import { MfaService } from '@nestjs/authentication';
import { and, eq } from 'drizzle-orm';
import request from 'supertest';
import { auditLog, staffSessions, users } from '../src/db/schema.js';
import { createTestApp, makeUser, totp } from './test-app.js';

describe('Staff dashboard sign-in (e2e)', () => {
  let t: Awaited<ReturnType<typeof createTestApp>>;
  let app: INestApplication;
  const http = () => request(app.getHttpServer());
  const ORIGIN = 'https://admin.test';
  const DEVICE = 'browser-1234';
  const cookieOf = (res: request.Response) => (res.headers['set-cookie'] as unknown as string[])[0].split(';')[0];
  const codeFor = (phone: string) => /(\d{6})/.exec(t.sms.filter((m) => m.phone === phone).at(-1)!.message)![1];

  /** A staff member with a confirmed authenticator, as `npm run staff` leaves them. */
  async function enrolledStaff(role: 'safety' | 'ops' = 'safety') {
    const staff = await makeUser(app, t.db, role);
    const mfa = app.get(MfaService);
    const { secret } = await mfa.enroll(staff.id, staff.phone);
    expect(await mfa.confirm(staff.id, totp(secret))).toBe(true);
    return { ...staff, secret };
  }

  async function smsStep(phone: string, status: number) {
    await http().post('/staff/auth/otp/request').set('origin', ORIGIN).send({ phone, deviceId: DEVICE }).expect(202);
    return http().post('/staff/auth/sign-in').set('origin', ORIGIN).send({ phone, deviceId: DEVICE, code: codeFor(phone) }).expect(status);
  }

  beforeAll(async () => {
    t = await createTestApp();
    app = t.app;
  });
  afterAll(() => app.close());

  it('SMS code, then authenticator code, then a session cookie that reaches staff routes', async () => {
    const staff = await enrolledStaff();
    const pending = await smsStep(staff.phone, 200);
    const pendingCookie = cookieOf(pending);
    expect(pending.headers['set-cookie'][0]).toMatch(/HttpOnly/i);
    expect(pending.headers['set-cookie'][0]).toMatch(/Secure/i);

    // half signed in: nothing works yet
    await http().get('/staff/auth/me').set('cookie', pendingCookie).expect(401);
    await http().get('/admin/sos').set('cookie', pendingCookie).expect(401);

    await http().post('/staff/auth/mfa').set({ cookie: pendingCookie, origin: ORIGIN }).send({ code: '000000' }).expect(401);
    const done = await http()
      .post('/staff/auth/mfa')
      .set({ cookie: pendingCookie, origin: ORIGIN })
      .send({ code: totp(staff.secret, 1) }) // the confirm used this period's code; each code works once
      .expect(200);
    expect(done.body).toMatchObject({ id: staff.id, role: 'safety' });
    const cookie = cookieOf(done);
    expect(cookie).not.toBe(pendingCookie); // new id after the second factor (session fixation)

    await http().get('/staff/auth/me').set('cookie', cookie).expect(200);
    await http().get('/admin/sos').set('cookie', cookie).expect(200);
    await http().get('/admin/driver-applications').set('cookie', cookie).expect(403); // ops' screen, not safety's
    const audit = await t.db.select().from(auditLog).where(and(eq(auditLog.actorId, staff.id), eq(auditLog.action, 'staff.signed_in')));
    expect(audit).toHaveLength(1);

    // 30 minutes idle: signed out
    await t.db.update(staffSessions).set({ lastActiveAt: new Date(Date.now() - 31 * 60_000) }).where(eq(staffSessions.userId, staff.id));
    await http().get('/staff/auth/me').set('cookie', cookie).expect(401);
  });

  it('refuses: no authenticator, not staff, another site, app tokens, after sign-out, after losing the role', async () => {
    const noMfa = await makeUser(app, t.db, 'ops');
    expect((await smsStep(noMfa.phone, 403)).body.message).toBe('Your authenticator is not set up. Ask an admin.');

    const rider = await makeUser(app, t.db);
    const before = t.sms.length;
    await http().post('/staff/auth/otp/request').set('origin', ORIGIN).send({ phone: rider.phone, deviceId: DEVICE }).expect(202);
    expect(t.sms.length).toBe(before); // same answer, but no code is sent to non-staff

    const staff = await enrolledStaff('ops');
    await http().post('/staff/auth/otp/request').send({ phone: staff.phone, deviceId: DEVICE }).expect(202);
    await http()
      .post('/staff/auth/sign-in')
      .set('origin', 'https://evil.example')
      .send({ phone: staff.phone, deviceId: DEVICE, code: codeFor(staff.phone) })
      .expect(403); // login CSRF

    await http().get('/admin/driver-applications').set('authorization', staff.auth).expect(401); // one factor only

    const other = await enrolledStaff('ops'); // a fresh number: codes can't be re-sent within a minute
    const cookie = cookieOf(
      await http()
        .post('/staff/auth/mfa')
        .set({ cookie: cookieOf(await smsStep(other.phone, 200)), origin: ORIGIN })
        .send({ code: totp(other.secret, 1) })
        .expect(200),
    );
    await http().get('/admin/driver-applications').set({ cookie, origin: 'https://evil.example' }).expect(200); // reads are harmless
    await http()
      .post('/admin/landmarks')
      .set({ cookie, origin: 'https://evil.example' })
      .send({ name: 'Planted', lat: 33.72, lng: 73.05 })
      .expect(401); // a cookie on another site's POST counts as no credentials

    await http().post('/staff/auth/sign-out').set({ cookie, origin: ORIGIN }).expect(204);
    await http().get('/staff/auth/me').set('cookie', cookie).expect(401);

    const demoted = await makeUser(app, t.db, 'ops');
    await t.db.update(users).set({ role: 'user' }).where(eq(users.id, demoted.id));
    await http().get('/staff/auth/me').set(demoted.dash).expect(401);
  });
});
