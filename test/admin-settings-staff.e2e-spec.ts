import type { INestApplication } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { auditLog, otpChallenges, staffInvites } from '../src/db/schema.js';
import { addDays, shiftDateOf } from '../src/fees/fee-rules.js';
import { createTestApp, makeUser, totp } from './test-app.js';

describe('Admin: settings, staff, audit log (e2e)', () => {
  let t: Awaited<ReturnType<typeof createTestApp>>;
  let app: INestApplication;
  const http = () => request(app.getHttpServer());
  const ORIGIN = 'https://admin.test';
  const today = shiftDateOf(new Date());
  const cookieOf = (res: request.Response) => (res.headers['set-cookie'] as unknown as string[])[0].split(';')[0];
  const codeFor = (phone: string) => /(\d{6})/.exec(t.sms.filter((m) => m.phone === phone).at(-1)!.message)![1];

  beforeAll(async () => {
    t = await createTestApp();
    app = t.app;
  });
  afterAll(() => app.close());

  it('settings: future changes only, valid tiers only, withdraw before they start, audit-logged; admin only', async () => {
    const admin = await makeUser(app, t.db, 'admin');
    const finance = await makeUser(app, t.db, 'finance');
    await http().get('/admin/settings').set(finance.dash).expect(403);

    const before = await http().get('/admin/settings').set(admin.dash).expect(200);
    expect(before.body.today).toBe(today);
    expect(before.body.fees).toEqual(expect.arrayContaining([expect.objectContaining({ vehicleType: 'car', percent: 8, dailyCap: 400 })]));

    const tiers = { vehicleType: 'car', percent: 8, dailyCap: 450 };
    const put = (body: object) => http().put('/admin/settings/fees').set(admin.dash).send(body);
    await put({ ...tiers, effectiveFrom: today }).expect(400); // today's bills would change mid-shift
    await put({ ...tiers, percent: 0, effectiveFrom: addDays(today, 3) }).expect(400);
    await put({ ...tiers, percent: 31, effectiveFrom: addDays(today, 3) }).expect(400);
    await put({ ...tiers, dailyCap: 0, effectiveFrom: addDays(today, 3) }).expect(400);
    await put({ ...tiers, halfFee: 180, effectiveFrom: addDays(today, 3) }).expect(400); // old fields are refused
    const saved = await put({ ...tiers, effectiveFrom: addDays(today, 3) }).expect(200);
    await put({ ...tiers, dailyCap: 500, effectiveFrom: addDays(today, 3) }).expect(200); // replaces the pending change
    const fares = await http()
      .put('/admin/settings/fares')
      .set(admin.dash)
      .send({ vehicleType: 'bike', base: 50, perKm: 24, perMin: 2, minimum: 110, effectiveFrom: addDays(today, 1) })
      .expect(200);

    const after = await http().get('/admin/settings').set(admin.dash).expect(200);
    expect(after.body.fees.filter((f: { effectiveFrom: string }) => f.effectiveFrom === addDays(today, 3))).toEqual([
      expect.objectContaining({ id: saved.body.id, dailyCap: 500 }),
    ]);

    const seed = before.body.fees.find((f: { effectiveFrom: string }) => f.effectiveFrom <= today);
    await http().delete(`/admin/settings/fees/${seed.id}`).set(admin.dash).expect(409); // already in force
    await http().delete(`/admin/settings/fares/${fares.body.id}`).set(admin.dash).expect(204);

    const log = await t.db.select().from(auditLog).where(eq(auditLog.actorId, admin.id));
    expect(log.map((a) => [a.action, a.target])).toEqual(
      expect.arrayContaining([
        ['settings.fees.saved', `fees:car:${addDays(today, 3)}`],
        ['settings.fares.withdrawn', `fares:bike:${addDays(today, 1)}`],
      ]),
    );
    expect(log.find((a) => a.action === 'settings.fees.saved')?.details).toContain('"dailyCap":450');
  });

  it('staff: admin adds someone; their first sign-in sets up the authenticator; then a normal sign-in works', async () => {
    const admin = await makeUser(app, t.db, 'admin');
    const ops = await makeUser(app, t.db, 'ops');
    const phone = `+923${Math.floor(100_000_000 + Math.random() * 899_999_999)}`;
    await http().post('/admin/staff').set(ops.dash).send({ phone, role: 'safety' }).expect(403); // admins only
    const added = await http().post('/admin/staff').set(admin.dash).send({ phone: phone.replace('+92', '0'), role: 'safety' }).expect(201);
    expect(added.body).toMatchObject({ phone, role: 'safety', authenticator: false, inviteExpiresAt: expect.any(String) });

    const smsStep = async () => {
      await http().post('/staff/auth/otp/request').set('origin', ORIGIN).send({ phone, deviceId: 'browser-new1' }).expect(202);
      return http().post('/staff/auth/sign-in').set('origin', ORIGIN).send({ phone, deviceId: 'browser-new1', code: codeFor(phone) });
    };
    const setup = await smsStep();
    expect(setup.status).toBe(200);
    expect(setup.body).toMatchObject({ next: 'enroll', ticket: expect.any(String), uri: expect.stringMatching(/^otpauth:\/\/totp\//) });
    expect(setup.headers['set-cookie']).toBeUndefined(); // no session of any kind yet
    const secret = new URL(setup.body.uri).searchParams.get('secret')!;

    await http().post('/staff/auth/enroll').send({ ticket: setup.body.ticket, code: '000000' }).expect(401);
    const done = await http().post('/staff/auth/enroll').set('origin', ORIGIN).send({ ticket: setup.body.ticket, code: totp(secret) }).expect(200);
    expect(done.body.recoveryCodes).toHaveLength(10);
    expect(done.body.me).toMatchObject({ role: 'safety' });
    await http().post('/staff/auth/enroll').set('origin', ORIGIN).send({ ticket: setup.body.ticket, code: totp(secret, 1) }).expect(401); // used up
    // both factors were shown (SMS code, then the new authenticator's code): signed in straight away
    const cookie = cookieOf(done);
    await http().get('/admin/sos').set('cookie', cookie).expect(200);

    // and a later sign-in goes the normal way
    await t.db.update(otpChallenges).set({ createdAt: new Date(Date.now() - 120_000) }).where(eq(otpChallenges.phone, phone)); // skip the 1-minute SMS gap
    const pending = await smsStep();
    expect(pending.body).toEqual({ next: 'mfa' });
    await http().post('/staff/auth/mfa').set({ cookie: cookieOf(pending), origin: ORIGIN }).send({ code: totp(secret, 1) }).expect(200);

    const list = await http().get('/admin/staff').set(admin.dash).expect(200);
    expect(list.body.find((s: { phone: string }) => s.phone === phone)).toMatchObject({ authenticator: true, inviteExpiresAt: null, lastSignInAt: expect.any(String) });

    // role change ends their session; the new role applies at the next sign-in
    await http().put(`/admin/staff/${added.body.id}/role`).set(admin.dash).send({ role: 'ops' }).expect(200);
    await http().get('/staff/auth/me').set('cookie', cookie).expect(401);

    // reset: authenticator gone, a fresh invite
    const reset = await http().post(`/admin/staff/${added.body.id}/reset-authenticator`).set(admin.dash).expect(200);
    expect(reset.body).toMatchObject({ authenticator: false, inviteExpiresAt: expect.any(String) });

    // remove: back to a normal user
    await http().delete(`/admin/staff/${added.body.id}`).set(admin.dash).expect(204);
    expect((await http().get('/admin/staff').set(admin.dash)).body.find((s: { phone: string }) => s.phone === phone)).toBeUndefined();
    expect(await t.db.select().from(staffInvites).where(eq(staffInvites.userId, added.body.id))).toEqual([]);

    // admins can't touch their own account
    await http().put(`/admin/staff/${admin.id}/role`).set(admin.dash).send({ role: 'ops' }).expect(403);
    await http().delete(`/admin/staff/${admin.id}`).set(admin.dash).expect(403);

    const actions = (await t.db.select().from(auditLog).where(eq(auditLog.actorId, admin.id))).map((a) => a.action);
    expect(actions).toEqual(expect.arrayContaining(['staff.added', 'staff.role_changed', 'staff.authenticator_reset', 'staff.removed']));
  });

  it('staff: an expired invite does not allow setting up an authenticator', async () => {
    const admin = await makeUser(app, t.db, 'admin');
    const phone = `+923${Math.floor(100_000_000 + Math.random() * 899_999_999)}`;
    const added = await http().post('/admin/staff').set(admin.dash).send({ phone, role: 'finance' }).expect(201);
    await t.db.update(staffInvites).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(staffInvites.userId, added.body.id));
    await http().post('/staff/auth/otp/request').set('origin', ORIGIN).send({ phone, deviceId: 'browser-exp1' }).expect(202);
    const res = await http().post('/staff/auth/sign-in').set('origin', ORIGIN).send({ phone, deviceId: 'browser-exp1', code: codeFor(phone) }).expect(403);
    expect(res.body.message).toBe('Your authenticator is not set up. Ask an admin.');
  });

  it('audit log: newest first, filtered by who, action prefix, target; admin only', async () => {
    const admin = await makeUser(app, t.db, 'admin');
    const ops = await makeUser(app, t.db, 'ops');
    await t.db.insert(auditLog).values([
      { actorId: ops.id, action: 'driver.suspended', target: 'driver:abc', details: 'Reports' },
      { actorId: ops.id, action: 'driver_application.approved', target: 'driver:abc' },
      { actorId: ops.id, action: 'trip.viewed', target: 'trip:xyz' },
    ]);
    await http().get('/admin/audit').set(ops.dash).expect(403);
    const mine = await http().get('/admin/audit').query({ phone: ops.phone }).set(admin.dash).expect(200);
    expect(mine.body.map((r: { action: string }) => r.action)).toEqual(['trip.viewed', 'driver_application.approved', 'driver.suspended']);
    expect(mine.body[2]).toMatchObject({ actorPhone: ops.phone, actorRole: 'ops', details: 'Reports' });
    const prefix = await http().get('/admin/audit').query({ phone: ops.phone, action: 'driver.' }).set(admin.dash).expect(200);
    expect(prefix.body.map((r: { action: string }) => r.action)).toEqual(['driver.suspended']); // "driver_application" not matched by "_"-as-wildcard
    const target = await http().get('/admin/audit').query({ target: 'trip:xyz' }).set(admin.dash).expect(200);
    expect(target.body).toHaveLength(1);
    await http().get('/admin/audit').query({ action: "x'; drop" }).set(admin.dash).expect(400);
  });
});
