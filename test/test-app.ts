import { createHmac, createSign, generateKeyPairSync, randomBytes, randomInt } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PasswordHasher, SessionService, TokenService } from '@nestjs/authentication';
import { getDrizzleToken } from '@nestjs/drizzle';
import { ThrottlerGuard } from '@nestjs/throttler';
import { PGlite } from '@electric-sql/pglite';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { configureApp } from '../src/app.setup.js';
import { SmsSender } from '../src/auth/sms-sender.js';
import { FIREBASE_VERIFIER, firebaseVerifier } from '../src/auth/firebase-auth.service.js';
import type { StaffRole } from '../src/auth/auth.js';
import { driverApplications, users } from '../src/db/schema.js';
import { DocumentStorage } from '../src/drivers/document-storage.js';
import {
  IntegrityDecoder,
  IntegrityService,
  IntegrityUnavailable,
  type IntegrityPayload,
} from '../src/integrity/integrity.js';
import { LiveKit } from '../src/sos/livekit.js';
import { PushSender, type PushMessage } from '../src/push/push.js';

Object.assign(process.env, {
  DATABASE_URL: 'postgres://unused:unused@localhost:5432/unused',
  JWT_SECRET: randomBytes(32).toString('hex'),
  FIELD_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  R2_ENDPOINT: 'https://r2.test',
  R2_BUCKET: 'test',
  R2_ACCESS_KEY_ID: 'test',
  R2_SECRET_ACCESS_KEY: 'test',
  PAYMENT_WEBHOOK_SECRET: randomBytes(32).toString('hex'),
  MFA_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
  DASHBOARD_ORIGIN: 'https://admin.test',
  TRACKING_BASE_URL: 'https://track.test',
  VALHALLA_URL: 'http://valhalla.test:8002',
  PHOTON_URL: 'http://photon.test:2322',
  FIREBASE_PROJECT_ID: 'ride-test',
});

// Stands in for Google's Firebase signing key: tests sign their own ID tokens with it.
const firebaseKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });

/** A Firebase phone-auth ID token for project ride-test, as Firebase would sign it; `claims` overrides any field. */
export function firebaseIdToken(phone: string, claims: Record<string, unknown> = {}, header: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const body = `${b64({ alg: 'RS256', kid: 'test', typ: 'JWT', ...header })}.${b64({
    iss: 'https://securetoken.google.com/ride-test',
    aud: 'ride-test',
    sub: `fb-${phone}`,
    iat: now,
    exp: now + 3600,
    auth_time: now,
    phone_number: phone,
    firebase: { identities: { phone: [phone] }, sign_in_provider: 'phone' },
    ...claims,
  })}`;
  return `${body}.${createSign('RSA-SHA256').update(body).sign(firebaseKeys.privateKey).toString('base64url')}`;
}

export async function migratedDb() {
  const db = drizzle({ client: new PGlite() });
  await migrate(db, { migrationsFolder: 'drizzle' });
  return db;
}

/** The real AppModule on PGlite, with fake R2 and SMS, and rate limits off (OTP's own per-phone limits stay on). */
export async function createTestApp() {
  const db = await migratedDb();
  const stored = new Map<string, Buffer>();
  const sms: { phone: string; message: string }[] = [];
  // Per SOS room: is the driver's video live? Unset = no (not streaming); null = LiveKit unreachable.
  const video = new Map<string, boolean | null>();
  const recording = new Set<string>(); // rooms with a server recording running
  const pushes: { token: string; message: PushMessage }[] = [];
  const { AppModule } = await import('../src/app.module.js'); // after the env is set
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(getDrizzleToken())
    .useValue(db)
    .overrideProvider(DocumentStorage)
    .useValue({
      put: async (key: string, body: Buffer) => void stored.set(key, body),
      get: async (key: string) => stored.get(key)!,
      signedUrl: async (key: string) => `https://r2.test/${key}?signed`,
      uploadUrl: async (key: string) => `https://r2.test/${key}?upload`,
      remove: async (key: string) => void stored.delete(key),
    })
    .overrideProvider(LiveKit)
    .useValue({
      url: 'wss://livekit.test',
      token: async (room: string, identity: string, grant: string) =>
        `${grant}:${room}:${identity}`,
      isPublishingVideo: async (room: string) =>
        video.has(room) ? video.get(room)! : false,
      isRecording: async (room: string) => recording.has(room),
      startRecording: async (room: string) => !!recording.add(room),
    })
    .overrideProvider(SmsSender)
    .useValue({
      send: async (phone: string, message: string) =>
        void sms.push({ phone, message }),
    })
    .overrideProvider(PushSender)
    .useValue({
      // Tokens starting 'stale' are dead at FCM; 'down' means FCM is unreachable.
      send: async (token: string, message: PushMessage) => {
        if (token.startsWith('down')) throw new Error('fcm down');
        if (token.startsWith('stale')) return 'stale';
        pushes.push({ token, message });
        return 'sent';
      },
    })
    .overrideProvider(IntegrityDecoder)
    .useValue({
      // Test tokens are the verdict itself (see deviceToken); 'invalid' = Google rejects it, 'down' = Google unreachable.
      // Like Google, a token from another app than the one asked about doesn't decode.
      decode: async (token: string, packageName: string) => {
        if (token === 'down') throw new IntegrityUnavailable('down');
        if (token === 'invalid') return null;
        const p = JSON.parse(
          Buffer.from(token, 'base64url').toString(),
        ) as IntegrityPayload;
        return p.requestDetails?.requestPackageName === packageName ? p : null;
      },
    })
    .overrideProvider(FIREBASE_VERIFIER)
    .useValue(firebaseVerifier('ride-test', firebaseKeys.publicKey))
    .overrideProvider(ThrottlerGuard)
    .useValue({ canActivate: () => true })
    .overrideProvider(PasswordHasher)
    .useValue(new PasswordHasher({ logN: 10 })) // cheap hashes in tests; production keeps the default cost
    .compile();
  const app: INestApplication = moduleRef.createNestApplication({
    rawBody: true,
  });
  configureApp(app);
  await app.init();
  return { app, db, stored, sms, video, recording, pushes };
}

type TestDb = Awaited<ReturnType<typeof migratedDb>>;

/** A user straight in the database, with a bearer token: no OTP round trip. */
export async function makeUser(
  app: INestApplication,
  db: TestDb,
  role: 'user' | StaffRole = 'user',
) {
  const [user] = await db
    .insert(users)
    .values({ phone: `+923${randomInt(100_000_000, 999_999_999)}`, role })
    .returning();
  const { accessToken } = await app.get(TokenService).issue(user.id);
  return {
    id: user.id,
    phone: user.phone,
    token: accessToken,
    auth: `Bearer ${accessToken}`,
    /** Dashboard headers (staff only reach admin routes this way): `.set(staff.dash)`. */
    dash: role === 'user' ? ({} as Record<string, string>) : await dashboardHeaders(app, user.id),
  };
}

/**
 * A dashboard session that already passed the authenticator step, as headers for supertest. The real sign-in
 * flow (SMS code + authenticator code) is covered in staff-auth.e2e-spec.ts.
 */
export async function dashboardHeaders(app: INestApplication, userId: string) {
  const { cookie } = await app.get(SessionService).create(userId, { mfa: 'verified' });
  return { cookie: cookie.split(';')[0], origin: 'https://admin.test' } as Record<string, string>;
}

/** A structurally valid JPEG (SOI, JFIF, scan) with random pixels: uploads parse it to strip metadata. */
export const TEST_JPEG = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
  Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01\0\0', 'latin1'),
  Buffer.from([0xff, 0xda, 0x00, 0x02]),
  randomBytes(64),
  Buffer.from([0xff, 0xd9]),
]);

/** An approved driver, skipping the document review. */
export async function makeDriver(
  app: INestApplication,
  db: TestDb,
  opts: { vehicleType?: 'bike' | 'rickshaw' | 'car' | 'premium'; gender?: 'male' | 'female' } = {},
) {
  const user = await makeUser(app, db);
  await db.insert(driverApplications).values({
    userId: user.id,
    status: 'approved',
    vehicleType: opts.vehicleType ?? 'car',
    gender: opts.gender ?? 'male',
    fullName: `${opts.gender === 'female' ? 'Ayesha' : 'Bilal'} Test`,
    cnicEncrypted: 'test',
    cnicHash: randomBytes(16).toString('hex'),
    licenseNumber: 'LIC-1',
    vehiclePlate: 'LEA-1234',
    vehicleMake: 'Suzuki',
    vehicleModel: 'Alto',
    vehicleColor: 'White',
    vehicleYear: 2020,
    recordingConsentAt: new Date(),
  });
  await db.update(users).set({ lastRole: 'driver' }).where(eq(users.id, user.id));
  return user;
}

/** A Play Integrity token as the fake decoder reads it: a passing verdict for [nonce] from [packageName], with [change] applied. */
export function deviceToken(
  nonce: string,
  change: (p: Required<IntegrityPayload>) => void = () => {},
  packageName = 'pk.rideapp.ride_app',
) {
  const p: Required<IntegrityPayload> = {
    requestDetails: {
      requestPackageName: packageName,
      nonce,
      timestampMillis: `${Date.now()}`,
    },
    appIntegrity: { appRecognitionVerdict: 'PLAY_RECOGNIZED' },
    deviceIntegrity: { deviceRecognitionVerdict: ['MEETS_DEVICE_INTEGRITY'] },
  };
  change(p);
  return Buffer.from(JSON.stringify(p)).toString('base64url');
}

/** A passing token for a driver going online. */
export const deviceOk = (app: INestApplication, user: { id: string }) =>
  deviceToken(app.get(IntegrityService).nonce(`online:${user.id}`));

/** RFC 6238 code for a base32 secret, `steps` periods from now (the authenticator app's side). */
export function totp(secret: string, steps = 0) {
  let bits = '';
  for (const c of secret.replace(/=+$/, '')) bits += 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0');
  const key = Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000) + steps));
  const h = createHmac('sha1', key).update(counter).digest();
  const o = h[19] & 0xf;
  return ((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).toString().padStart(6, '0');
}


/** Answers every Valhalla route with 8 km / 15 min (a car's suggested fare is then 540, range 380-810). Call in beforeAll. */
export function fakeValhalla() {
  const realFetch = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
    if (!new URL(String(input)).host.startsWith('valhalla.test')) return realFetch(input, init);
    return new Response(JSON.stringify({ trip: { summary: { length: 8, time: 900 }, legs: [{ shape: 'x', maneuvers: [] }] } }));
  });
}
