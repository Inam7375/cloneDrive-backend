import { randomInt } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { IntegrityService } from '../src/integrity/integrity.js';
import { DEVICE_BLOCKED, DEVICE_RECHECK } from '../src/rides/rides.service.js';
import {
  createTestApp,
  deviceOk,
  deviceToken,
  makeDriver,
} from './test-app.js';

const NEAR = { lat: 33.72, lng: 73.05 };

describe('Device integrity (e2e)', () => {
  let app: INestApplication;
  let sms: { phone: string; message: string }[];
  let db: Awaited<ReturnType<typeof createTestApp>>['db'];
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    ({ app, sms, db } = await createTestApp());
  });

  afterAll(() => app.close());

  describe('sign-in: checked, never blocks', () => {
    const DEVICE = 'device-integrity1';
    const signIn = async (token: (nonce: string) => string | undefined) => {
      const phone = `03${randomInt(100_000_000, 999_999_999)}`;
      const res = await http()
        .post('/auth/otp/request')
        .send({ phone, deviceId: DEVICE })
        .expect(202);
      const nonce = res.body.integrityNonce as string;
      expect(nonce).toMatch(/^[A-Za-z0-9_-]{16,500}$/); // Play Integrity's nonce format
      const code = sms.at(-1)!.message.match(/\d{6}/)![0];
      const out = await http()
        .post('/auth/otp/verify')
        .send({ phone, code, deviceId: DEVICE, integrityToken: token(nonce) })
        .expect(200);
      expect(out.body.accessToken).toBeTruthy();
      return out.body.deviceCheck as string;
    };

    it('passes a genuine device, flags a rooted one or a missing token, reports Google being down', async () => {
      expect(await signIn((n) => deviceToken(n))).toBe('passed');
      expect(
        await signIn((n) => deviceToken(n, (p) => (p.deviceIntegrity = {}))),
      ).toBe('failed');
      expect(await signIn(() => undefined)).toBe('failed');
      expect(await signIn(() => 'down')).toBe('unavailable');
    });

    it("a nonce from someone else's sign-in doesn't count", async () => {
      const other = app
        .get(IntegrityService)
        .nonce('login:+923000000000:device-other1');
      expect(await signIn(() => deviceToken(other))).toBe('failed');
    });
  });

  describe('going online: drivers on a failing phone are blocked', () => {
    const goOnline = (driver: { auth: string }, integrityToken?: string) =>
      http()
        .put('/driver/location')
        .set('authorization', driver.auth)
        .send({ ...NEAR, online: true, integrityToken });

    it.each([
      [
        'rooted: no device verdict',
        (n: string) => deviceToken(n, (p) => (p.deviceIntegrity = {})),
      ],
      [
        'only basic integrity (unlocked bootloader)',
        (n: string) =>
          deviceToken(
            n,
            (p) =>
              (p.deviceIntegrity.deviceRecognitionVerdict = [
                'MEETS_BASIC_INTEGRITY',
              ]),
          ),
      ],
      [
        'modified or sideloaded app',
        (n: string) =>
          deviceToken(
            n,
            (p) =>
              (p.appIntegrity.appRecognitionVerdict = 'UNRECOGNIZED_VERSION'),
          ),
      ],
      [
        'token for another app',
        (n: string) =>
          deviceToken(
            n,
            (p) => (p.requestDetails.requestPackageName = 'com.evil.clone'),
          ),
      ],
      [
        'stale token',
        (n: string) =>
          deviceToken(
            n,
            (p) =>
              (p.requestDetails.timestampMillis = `${Date.now() - 10 * 60_000}`),
          ),
      ],
      ['tampered nonce', (n: string) => deviceToken(`${n.slice(0, -2)}AA`)],
      ['Google rejects the token', () => 'invalid'],
    ])('%s → 403', async (_, make) => {
      const driver = await makeDriver(app, db);
      const { body } = await http()
        .get('/driver/integrity-nonce')
        .set('authorization', driver.auth)
        .expect(200);
      const res = await goOnline(driver, make(body.nonce as string)).expect(
        403,
      );
      expect(res.body.message).toBe(DEVICE_BLOCKED);
    });

    it('no token at all: asked to go online again (403), not told the phone is bad', async () => {
      const res = await goOnline(await makeDriver(app, db)).expect(403);
      expect(res.body.message).toBe(DEVICE_RECHECK);
    });

    it('a nonce issued to another driver is refused', async () => {
      const [a, b] = [await makeDriver(app, db), await makeDriver(app, db)];
      await goOnline(b, deviceOk(app, a)).expect(403);
    });

    it('Google down: fail closed with "try again" (503), not a device ban', async () => {
      await goOnline(await makeDriver(app, db), 'down').expect(503);
    });

    it('a genuine phone goes online once; heartbeats need no new check until it goes offline', async () => {
      const driver = await makeDriver(app, db);
      await goOnline(driver, deviceOk(app, driver)).expect(200);
      await goOnline(driver).expect(200); // heartbeat
      await http()
        .put('/driver/location')
        .set('authorization', driver.auth)
        .send({ ...NEAR, online: false })
        .expect(200);
      await goOnline(driver).expect(403); // back online = new check
      await goOnline(driver, deviceOk(app, driver)).expect(200);
    });
  });
});
