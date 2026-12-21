import type { INestApplication } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import {
  auditLog,
  driverApplications,
  recordings,
  rideRequests,
  sosIncidents,
  trips,
  users,
} from '../src/db/schema.js';
import { SosService } from '../src/sos/sos.service.js';
import { createTestApp, dashboardHeaders, makeDriver, makeUser, deviceOk } from './test-app.js';

const AT = { lat: 33.7, lng: 73.05 };
const MIN = 60_000;

describe('SOS (e2e)', () => {
  let app: INestApplication;
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  const http = () => request(app.getHttpServer());
  const sos = () => app.get(SosService);

  beforeAll(async () => {
    ctx = await createTestApp();
    app = ctx.app;
  });

  afterAll(() => app.close());

  /** A rider and driver on an in-progress trip. */
  const onTrip = async () => {
    const { db } = ctx;
    const rider = await makeUser(app, db);
    const driver = await makeDriver(app, db);
    const [req] = await db
      .insert(rideRequests)
      .values({
        riderId: rider.id,
        vehicleType: 'car',
        pickupLat: 33.72,
        pickupLng: 73.05,
        pickupAddress: 'A',
        dropoffLat: 33.69,
        dropoffLng: 73.03,
        dropoffAddress: 'B',
        offeredFare: 500,
        status: 'accepted',
        expiresAt: new Date(),
      })
      .returning();
    const [trip] = await db
      .insert(trips)
      .values({
        rideRequestId: req.id,
        riderId: rider.id,
        driverId: driver.id,
        agreedFare: 500,
        status: 'in_progress',
      })
      .returning();
    return { rider, driver, trip };
  };
  const trigger = (auth: string, tripId: string) =>
    http()
      .post('/sos')
      .set('authorization', auth)
      .send({ tripId, ...AT });
  const incident = async (id: string) =>
    (
      await ctx.db.select().from(sosIncidents).where(eq(sosIncidents.id, id))
    )[0];
  const driverApp = async (id: string) =>
    (
      await ctx.db
        .select()
        .from(driverApplications)
        .where(eq(driverApplications.userId, id))
    )[0];

  it('driver SOS: the driver\'s own contacts and the rider\'s contacts both get the link', async () => {
    const { rider, driver, trip } = await onTrip();
    const set = (auth: string, phone: string) =>
      http().put('/me/trusted-contacts').set('authorization', auth).send({ contacts: [{ name: 'Family', phone }] }).expect(200);
    await set(rider.auth, '03221234567');
    await set(driver.auth, '03331234567');
    await trigger(driver.auth, trip.id).expect(201);
    const to = (phone: string) => ctx.sms.filter((s) => s.phone === phone).map((s) => s.message);
    expect(to('+923331234567')).toEqual([expect.stringMatching(new RegExp(`^EMERGENCY: \\${driver.phone} pressed SOS during a ride they were driving\\. Live location: `))]);
    expect(to('+923221234567')).toEqual([expect.stringMatching(new RegExp(`^EMERGENCY: SOS was pressed during \\${rider.phone}'s ride\\.`))]);
  });

  it('keeps up to 5 trusted contacts, normalised, never yourself', async () => {
    const u = await makeUser(app, ctx.db);
    const put = (contacts: object[]) =>
      http()
        .put('/me/trusted-contacts')
        .set('authorization', u.auth)
        .send({ contacts });
    const ok = await put([{ name: 'Ammi', phone: '0300 1234567' }]).expect(200);
    expect(ok.body).toEqual([{ name: 'Ammi', phone: '+923001234567' }]);
    await put(
      Array.from({ length: 6 }, (_, i) => ({
        name: `C${i}`,
        phone: `+92300000000${i}`,
      })),
    ).expect(400);
    await put([
      { name: 'A', phone: '03001234567' },
      { name: 'B', phone: '+923001234567' },
    ]).expect(400); // same phone twice
    const [me] = (
      await http()
        .get('/me/trusted-contacts')
        .set('authorization', u.auth)
        .expect(200)
    ).body as { phone: string }[];
    expect(me.phone).toBe('+923001234567');
  });

  it('rider SOS: incident, staff + both phones told, contacts get a tracking link that dies on close', async () => {
    const { rider, driver, trip } = await onTrip();
    await http()
      .put('/me/trusted-contacts')
      .set('authorization', rider.auth)
      .send({ contacts: [{ name: 'Bhai', phone: '03111111111' }] })
      .expect(200);

    const res = await trigger(rider.auth, trip.id).expect(201);
    expect(res.body).toMatchObject({
      tripId: trip.id,
      status: 'open',
      role: 'rider',
    });
    expect(res.body.trackTokenHash).toBeUndefined();

    // A second press returns the same incident, and no second SMS.
    const again = await trigger(rider.auth, trip.id).expect(201);
    expect(again.body.id).toBe(res.body.id);
    const texts = ctx.sms.filter((s) => s.phone === '+923111111111');
    expect(texts).toHaveLength(1);

    const token = /\/t\/([A-Za-z0-9_-]{43})/.exec(texts[0].message)![1];
    const track = await http().get(`/track/${token}`).expect(200);
    expect(track.body).toMatchObject({
      status: 'open',
      rider: { lat: AT.lat, lng: AT.lng },
      driver: null,
    });
    expect(JSON.stringify(track.body)).not.toContain(rider.id);
    await http()
      .get(`/track/${'x'.repeat(43)}`)
      .expect(404);

    // Driver shares location and gets a publish token; the rider can't get one.
    await http()
      .post(`/sos/${res.body.id}/location`)
      .set('authorization', driver.auth)
      .send({ lat: 33.71, lng: 73.06 })
      .expect(200);
    const stream = await http()
      .post(`/sos/${res.body.id}/stream-token`)
      .set('authorization', driver.auth)
      .expect(200);
    expect(stream.body).toEqual({
      url: 'wss://livekit.test',
      room: `sos-${res.body.id}`,
      token: `publish:sos-${res.body.id}:${driver.id}`,
    });
    await http()
      .post(`/sos/${res.body.id}/stream-token`)
      .set('authorization', rider.auth)
      .expect(403);

    // Outsiders see nothing.
    const stranger = await makeUser(app, ctx.db);
    await http()
      .post(`/sos/${res.body.id}/location`)
      .set('authorization', stranger.auth)
      .send(AT)
      .expect(404);
    await trigger(stranger.auth, trip.id).expect(404);

    const staff = await makeUser(app, ctx.db, 'safety');
    await http()
      .post(`/admin/sos/${res.body.id}/close`)
      .set(staff.dash)
      .send({ outcome: 'false_alarm', notes: 'Rider pressed by mistake' })
      .expect(200);
    await http().get(`/track/${token}`).expect(410);
  });

  it('recordings: participant upload slot, staff signed link, every view audited', async () => {
    const { rider, trip } = await onTrip();
    const { body: inc } = await trigger(rider.auth, trip.id).expect(201);
    const slot = await http()
      .post(`/sos/${inc.id}/recordings`)
      .set('authorization', rider.auth)
      .send({ contentType: 'audio/aac', sizeBytes: 1000 })
      .expect(201);
    expect(slot.body).toMatchObject({
      method: 'PUT',
      uploadUrl: expect.stringContaining(`sos/${inc.id}/${rider.id}/`),
    });
    await http()
      .post(`/sos/${inc.id}/recordings`)
      .set('authorization', rider.auth)
      .send({ contentType: 'text/html', sizeBytes: 10 })
      .expect(400);

    const staff = await makeUser(app, ctx.db, 'safety');
    await http()
      .get(`/admin/sos/${inc.id}/recordings/${slot.body.recordingId}/url`)
      .set('authorization', rider.auth)
      .expect(401);
    const link = await http()
      .get(`/admin/sos/${inc.id}/recordings/${slot.body.recordingId}/url`)
      .set(staff.dash)
      .expect(200);
    expect(link.body.url).toContain('?signed');
    const audits = await ctx.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.actorId, staff.id));
    expect(audits.map((a) => a.action)).toContain('recording.viewed');
  });

  it('safety desk: list, detail with phones, accept once, watch token, staff never handle their own incident', async () => {
    const { rider, trip } = await onTrip();
    const { body: inc } = await trigger(rider.auth, trip.id).expect(201);
    const agent = await makeUser(app, ctx.db, 'safety');
    const other = await makeUser(app, ctx.db, 'admin');
    const as = (u: { dash: Record<string, string> }) => (r: request.Test) => r.set(u.dash);

    const open = await as(agent)(http().get('/admin/sos?status=open')).expect(
      200,
    );
    expect(open.body.map((i: { id: string }) => i.id)).toContain(inc.id);
    await http().get('/admin/sos').set('authorization', rider.auth).expect(401);

    const detail = await as(agent)(http().get(`/admin/sos/${inc.id}`)).expect(
      200,
    );
    expect(detail.body.rider.phone).toMatch(/^\+923/);
    expect(detail.body.driver.plate).toBe('LEA-1234');
    expect(detail.body.trackTokenHash).toBeUndefined();

    const live = await as(agent)(http().get(`/admin/sos/${inc.id}/live`)).expect(200);
    expect(live.body).toMatchObject({ status: 'open', agentId: null });
    expect(Array.isArray(live.body.trail)).toBe(true);
    await as(agent)(http().post(`/admin/sos/${inc.id}/accept`)).expect(200);
    await as(other)(http().post(`/admin/sos/${inc.id}/accept`)).expect(409);
    const watch = await as(agent)(
      http().post(`/admin/sos/${inc.id}/watch-token`),
    ).expect(200);
    expect(watch.body.token).toBe(`subscribe:sos-${inc.id}:staff:${agent.id}`);

    // A staff member who is the rider in an incident can't see or act on it.
    const staffRider = await onTrip();
    await ctx.db
      .update(users)
      .set({ role: 'safety' })
      .where(eq(users.id, staffRider.rider.id));
    const staffAsRider = { dash: await dashboardHeaders(app, staffRider.rider.id) };
    const { body: own } = await trigger(
      staffRider.rider.auth,
      staffRider.trip.id,
    ).expect(201);
    await as(staffAsRider)(http().get(`/admin/sos/${own.id}`)).expect(403);
    await as(staffAsRider)(http().get(`/admin/sos/${own.id}/live`)).expect(403);
    await as(staffAsRider)(
      http().post(`/admin/sos/${own.id}/accept`),
    ).expect(409);
    await as(staffAsRider)(
      http()
        .post(`/admin/sos/${own.id}/close`)
        .send({ outcome: 'false_alarm', notes: 'nothing here' }),
    ).expect(409);
  });

  it('driver video missing > 60 s: suspended pending review; false alarm lifts it, ban keeps it', async () => {
    const { rider, driver, trip } = await onTrip();
    const { body: inc } = await trigger(rider.auth, trip.id).expect(201);
    const opened = (await incident(inc.id)).openedAt.getTime();

    // Streaming: seen, not suspended.
    ctx.video.set(`sos-${inc.id}`, true);
    await sos().checkStreams(new Date(opened + 30_000));
    expect((await incident(inc.id)).driverStreamSeenAt).not.toBeNull();

    // Live video starts one server recording of the driver, registered for the desk; a running one isn't doubled.
    await sos().checkStreams(new Date(opened + 31_000));
    const server = await ctx.db
      .select()
      .from(recordings)
      .where(eq(recordings.incidentId, inc.id));
    expect(server).toEqual([
      expect.objectContaining({
        userId: driver.id,
        contentType: 'video/mp4',
        sizeBytes: 0,
      }),
    ]);
    expect(server[0].r2Key).toMatch(
      new RegExp(`^sos/${inc.id}/${driver.id}/server-\\d+\\.mp4$`),
    );
    // Driver dropped and came back: the old recording ended, a new file starts.
    ctx.recording.delete(`sos-${inc.id}`);
    await sos().checkStreams(new Date(opened + 32_000));
    expect(
      await ctx.db
        .select()
        .from(recordings)
        .where(eq(recordings.incidentId, inc.id)),
    ).toHaveLength(2);

    // LiveKit unreachable: never punished.
    ctx.video.set(`sos-${inc.id}`, null);
    await sos().checkStreams(new Date(opened + 5 * MIN));
    expect((await driverApp(driver.id)).suspendedAt).toBeNull();

    // Stream gone: within 60 s of last seen is fine, after that suspended.
    ctx.video.set(`sos-${inc.id}`, false);
    await sos().checkStreams(new Date(opened + 32_000 + 50_000));
    expect((await driverApp(driver.id)).suspendedAt).toBeNull();
    await sos().checkStreams(new Date(opened + 32_000 + 61_000));
    expect((await driverApp(driver.id)).suspendedAt).not.toBeNull();
    await http()
      .put('/driver/location')
      .set('authorization', driver.auth)
      .send({ ...AT, online: true, integrityToken: deviceOk(app, driver) })
      .expect(403);

    const staff = await makeUser(app, ctx.db, 'safety');
    await http()
      .post(`/admin/sos/${inc.id}/close`)
      .set(staff.dash)
      .send({ outcome: 'false_alarm', notes: 'Phone battery died' })
      .expect(200);
    expect((await driverApp(driver.id)).suspendedAt).toBeNull();

    // A ban keeps the driver suspended and police_case puts recordings on hold.
    const t2 = await onTrip();
    const { body: inc2 } = await trigger(t2.rider.auth, t2.trip.id).expect(201);
    await http()
      .post(`/sos/${inc2.id}/recordings`)
      .set('authorization', t2.driver.auth)
      .send({ contentType: 'video/mp4', sizeBytes: 5000 })
      .expect(201);
    await http()
      .post(`/admin/sos/${inc2.id}/close`)
      .set(staff.dash)
      .send({ outcome: 'police_case', notes: 'Harassment reported to 15' })
      .expect(200);
    expect((await driverApp(t2.driver.id)).suspendedReason).toBe(
      `sos:${inc2.id}:police_case`,
    );
    const [rec] = await ctx.db
      .select()
      .from(recordings)
      .where(eq(recordings.incidentId, inc2.id));
    expect(rec.legalHold).toBe(true);
  });

  it('purges recordings after 30 days, except on legal hold or while the incident is open', async () => {
    const t = await onTrip();
    const { body: inc } = await trigger(t.rider.auth, t.trip.id).expect(201);
    const slot = await http()
      .post(`/sos/${inc.id}/recordings`)
      .set('authorization', t.rider.auth)
      .send({ contentType: 'audio/aac', sizeBytes: 10 })
      .expect(201);
    const later = new Date(Date.now() + 31 * 24 * 60 * MIN);
    // purgeRecordings sweeps every incident, so check this recording, not the count.
    const mine = () =>
      ctx.db
        .select()
        .from(recordings)
        .where(eq(recordings.id, slot.body.recordingId));

    await sos().purgeRecordings(later);
    expect(await mine()).toHaveLength(1); // incident still open
    const staff = await makeUser(app, ctx.db, 'safety');
    await http()
      .post(`/admin/sos/${inc.id}/close`)
      .set(staff.dash)
      .send({ outcome: 'warning', notes: 'Driver warned' })
      .expect(200);
    await sos().purgeRecordings(new Date());
    expect(await mine()).toHaveLength(1); // not 30 days yet
    await sos().purgeRecordings(later);
    expect(await mine()).toEqual([]);

    // The phone's last chunk can still arrive just after closing; an old incident takes nothing.
    await http()
      .post(`/sos/${inc.id}/recordings`)
      .set('authorization', t.rider.auth)
      .send({ contentType: 'audio/mp4', sizeBytes: 10 })
      .expect(201);
    await ctx.db
      .update(sosIncidents)
      .set({ closedAt: new Date(Date.now() - 11 * MIN) })
      .where(eq(sosIncidents.id, inc.id));
    await http()
      .post(`/sos/${inc.id}/recordings`)
      .set('authorization', t.rider.auth)
      .send({ contentType: 'audio/mp4', sizeBytes: 10 })
      .expect(404);
  });

  it('SOS needs an active trip', async () => {
    const { rider, trip } = await onTrip();
    await ctx.db
      .update(trips)
      .set({ status: 'completed' })
      .where(eq(trips.id, trip.id));
    await trigger(rider.auth, trip.id).expect(404);
  });
});
