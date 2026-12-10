import type { INestApplication } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { FieldCipher } from '../src/common/field-cipher.js';
import { driverApplications, driverLocations, fakeGpsFlags } from '../src/db/schema.js';
import { RealtimeGateway } from '../src/realtime/realtime.gateway.js';
import { FAKE_GPS } from '../src/rides/rides.service.js';
import { createTestApp, deviceOk, makeDriver, makeUser } from './test-app.js';

const AT = { lat: 33.72, lng: 73.05 };
const FAKE = { lat: 24.86, lng: 67.0 };

describe('Fake GPS (e2e)', () => {
  let t: Awaited<ReturnType<typeof createTestApp>>;
  let app: INestApplication;
  const http = () => request(app.getHttpServer());
  const beat = (auth: string, body: object) => http().put('/driver/location').set('authorization', auth).send(body);
  const flags = (id: string) => t.db.select().from(fakeGpsFlags).where(eq(fakeGpsFlags.driverId, id));
  const online = async (id: string) =>
    (await t.db.select().from(driverLocations).where(eq(driverLocations.driverId, id)))[0]?.online;

  beforeAll(async () => {
    t = await createTestApp();
    app = t.app;
  });
  afterAll(() => app.close());

  it('takes an online driver offline, refuses, records it once a minute and alerts staff', async () => {
    const staff = vi.spyOn(app.get(RealtimeGateway), 'notifyStaff');
    const d = await makeDriver(app, t.db);
    await beat(d.auth, { ...AT, online: true, integrityToken: deviceOk(app, d) }).expect(200);
    expect(await online(d.id)).toBe(true);

    const res = await beat(d.auth, { ...FAKE, online: true, mocked: true }).expect(403);
    expect(res.body.message).toBe(FAKE_GPS);
    expect(await online(d.id)).toBe(false);
    await http().get('/driver/ride-requests').set('authorization', d.auth).expect(409); // offline: no requests, not matched
    await beat(d.auth, { ...FAKE, online: true, mocked: true }).expect(403);

    const rows = await flags(d.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject(FAKE);
    expect(staff).toHaveBeenCalledTimes(1);
    expect(staff).toHaveBeenCalledWith('driver.fake_gps', expect.objectContaining({ driverId: d.id, ...FAKE }));
  });

  it('is checked before the device check, so a faked going-online costs no Play Integrity call', async () => {
    const d = await makeDriver(app, t.db);
    const res = await beat(d.auth, { ...FAKE, online: true, mocked: true }).expect(403);
    expect(res.body.message).toBe(FAKE_GPS);
    expect(await flags(d.id)).toHaveLength(1);
  });

  it('going offline with fake GPS on is not flagged', async () => {
    const d = await makeDriver(app, t.db);
    await beat(d.auth, { ...FAKE, online: false, mocked: true }).expect(200);
    expect(await flags(d.id)).toHaveLength(0);
  });

  it('staff see the flags when reviewing the driver', async () => {
    const d = await makeDriver(app, t.db);
    await t.db
      .update(driverApplications)
      .set({ cnicEncrypted: app.get(FieldCipher).encrypt('3520112345671') })
      .where(eq(driverApplications.userId, d.id));
    await beat(d.auth, { ...FAKE, online: true, mocked: true }).expect(403);
    const ops = await makeUser(app, t.db, 'ops');
    const res = await http().get(`/admin/driver-applications/${d.id}`).set('authorization', ops.auth).expect(200);
    expect(res.body.fakeGpsLast30Days.count).toBe(1);
    expect(res.body.fakeGpsLast30Days.lastAt).toBeTruthy();
  });

  it('rejects a non-boolean mocked flag', async () => {
    const d = await makeDriver(app, t.db);
    await beat(d.auth, { ...AT, online: false, mocked: 'no' }).expect(400);
  });
});
