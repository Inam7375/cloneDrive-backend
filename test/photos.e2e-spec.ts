import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { driverDocuments, rideRequests, trips } from '../src/db/schema.js';
import { createTestApp, makeDriver, makeUser, TEST_JPEG } from './test-app.js';

/** TEST_JPEG with an EXIF block carrying a fake GPS note. */
const exifJpeg = () => {
  const payload = Buffer.from('Exif\0\0MM\0*\0\0\0\x08\0\0GPS 33.68N 73.04E', 'latin1');
  const head = Buffer.from([0xff, 0xe1, 0, 0]);
  head.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([TEST_JPEG.subarray(0, 2), head, payload, TEST_JPEG.subarray(2)]);
};
const binary = (res: request.Response, cb: (err: Error | null, body: Buffer) => void) => {
  const parts: Buffer[] = [];
  res.on('data', (c: Buffer) => parts.push(c));
  res.on('end', () => cb(null, Buffer.concat(parts)));
};

describe('Profile photos (e2e)', () => {
  let t: Awaited<ReturnType<typeof createTestApp>>;
  let app: INestApplication;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    t = await createTestApp();
    app = t.app;
  });
  afterAll(() => app.close());

  it('upload, read back without metadata, remove', async () => {
    const me = await makeUser(app, t.db);
    await http().get('/me/profile/photo').set('authorization', me.auth).expect(404);

    const up = await http().put('/me/profile/photo').set('authorization', me.auth).attach('file', exifJpeg(), 'me.jpg').expect(200);
    expect(up.body.photoAt).toBeTruthy();
    expect((await http().get('/me/profile').set('authorization', me.auth)).body.photoAt).toBe(up.body.photoAt);

    const res = await http().get('/me/profile/photo').set('authorization', me.auth).buffer(true).parse(binary).expect(200);
    expect(res.headers['content-type']).toBe('image/jpeg');
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect((res.body as Buffer).toString('latin1')).not.toContain('GPS');
    expect(t.stored.get(`users/${me.id}/photo`)!.toString('latin1')).not.toContain('GPS');

    await http().delete('/me/profile/photo').set('authorization', me.auth).expect(204);
    await http().get('/me/profile/photo').set('authorization', me.auth).expect(404);
    expect((await http().get('/me/profile').set('authorization', me.auth)).body.photoAt).toBeNull();
  });

  it('refuses non-images, PDFs, damaged files and anonymous callers', async () => {
    const me = await makeUser(app, t.db);
    const put = (file: Buffer) => http().put('/me/profile/photo').set('authorization', me.auth).attach('file', file, 'x.jpg');
    await put(Buffer.from('<script>alert(1)</script>')).expect(415);
    await put(Buffer.from('%PDF-1.7 fake')).expect(415);
    await put(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x40, 0x00, 1, 2])).expect(400);
    await http().put('/me/profile/photo').attach('file', TEST_JPEG, 'x.jpg').expect(401);
  });

  it("the rider of an active trip sees the driver's verified selfie; no one else, and not after the trip", async () => {
    const rider = await makeUser(app, t.db);
    const stranger = await makeUser(app, t.db);
    const driver = await makeDriver(app, t.db);
    t.stored.set(`drivers/${driver.id}/selfie`, TEST_JPEG);
    await t.db.insert(driverDocuments).values({
      userId: driver.id,
      type: 'selfie',
      storageKey: `drivers/${driver.id}/selfie`,
      contentType: 'image/jpeg',
      sizeBytes: TEST_JPEG.length,
    });
    const [req] = await t.db
      .insert(rideRequests)
      .values({
        riderId: rider.id,
        vehicleType: 'car',
        pickupLat: 33.72,
        pickupLng: 73.05,
        pickupAddress: 'F-7 Markaz',
        dropoffLat: 33.69,
        dropoffLng: 73.03,
        dropoffAddress: 'Blue Area',
        offeredFare: 400,
        status: 'accepted',
        expiresAt: new Date(),
      })
      .returning();
    const [trip] = await t.db
      .insert(trips)
      .values({ rideRequestId: req.id, riderId: rider.id, driverId: driver.id, agreedFare: 400, status: 'driver_assigned' })
      .returning();
    const photo = (auth: string) => http().get(`/trips/${trip.id}/driver-photo`).set('authorization', auth);

    const res = await photo(rider.auth).buffer(true).parse(binary).expect(200);
    expect(res.body).toEqual(TEST_JPEG);
    await photo(stranger.auth).expect(404);
    await photo(driver.auth).expect(404); // the endpoint is for riders

    await http().post(`/trips/${trip.id}/cancel`).set('authorization', rider.auth).expect(200);
    await photo(rider.auth).expect(404);
  });
});
