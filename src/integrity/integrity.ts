import { Inject, Injectable, Logger } from '@nestjs/common';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { GoogleAuth, parseServiceAccount, type ServiceAccount } from '../common/google-auth.js';
import { CONFIG, type Config } from '../config.js';

/** The parts of Google's decoded verdict we check (https://developer.android.com/google/play/integrity/verdicts). */
export type IntegrityPayload = {
  requestDetails?: {
    requestPackageName?: string;
    nonce?: string;
    timestampMillis?: string;
  };
  appIntegrity?: { appRecognitionVerdict?: string };
  deviceIntegrity?: { deviceRecognitionVerdict?: string[] };
};

/** Google could not be asked (network, quota, 5xx): not the device's fault. */
export class IntegrityUnavailable extends Error {}

export abstract class IntegrityDecoder {
  /** The verdict, or null when Google says the token is invalid (including: not from [packageName]). */
  abstract decode(token: string, packageName: string): Promise<IntegrityPayload | null>;
}

type Fetch = typeof fetch;

/** Google decrypts and verifies the token server-side; we authenticate as the service account linked in Play Console. */
export class GoogleIntegrityDecoder extends IntegrityDecoder {
  private readonly auth: GoogleAuth;

  constructor(
    account: ServiceAccount,
    private readonly http: Fetch = fetch,
  ) {
    super();
    this.auth = new GoogleAuth(account, 'https://www.googleapis.com/auth/playintegrity', http);
  }

  async decode(token: string, packageName: string): Promise<IntegrityPayload | null> {
    let res: Response;
    try {
      res = await this.http(
        `https://playintegrity.googleapis.com/v1/${packageName}:decodeIntegrityToken`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${await this.auth.accessToken()}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ integrityToken: token }),
          signal: AbortSignal.timeout(5000),
        },
      );
    } catch (e) {
      throw new IntegrityUnavailable(String(e));
    }
    if (res.status === 400) return null;
    if (!res.ok)
      throw new IntegrityUnavailable(`decodeIntegrityToken ${res.status}`);
    return ((await res.json()) as { tokenPayloadExternal: IntegrityPayload })
      .tokenPayloadExternal;
  }
}

/**
 * Development only: debug app builds can't pass Play Integrity, so they send `dev:<nonce>` and this passes it.
 * Refused in production (see integrityDecoderProvider).
 */
class DevIntegrityDecoder extends IntegrityDecoder {
  private readonly logger = new Logger('DevIntegrity');

  async decode(token: string, packageName: string): Promise<IntegrityPayload | null> {
    if (!token.startsWith('dev:')) return null;
    this.logger.warn(
      'Play Integrity not configured: passing a dev device check',
    );
    return {
      requestDetails: {
        requestPackageName: packageName,
        nonce: token.slice(4),
        timestampMillis: `${Date.now()}`,
      },
      appIntegrity: { appRecognitionVerdict: 'PLAY_RECOGNIZED' },
      deviceIntegrity: { deviceRecognitionVerdict: ['MEETS_DEVICE_INTEGRITY'] },
    };
  }
}

export const integrityDecoderProvider = {
  provide: IntegrityDecoder,
  inject: [CONFIG],
  useFactory: (c: Config): IntegrityDecoder => {
    if (c.PLAY_INTEGRITY_CREDENTIALS) {
      return new GoogleIntegrityDecoder(
        parseServiceAccount(c.PLAY_INTEGRITY_CREDENTIALS),
      );
    }
    if (process.env.NODE_ENV === 'production')
      throw new Error('PLAY_INTEGRITY_CREDENTIALS is required in production');
    return new DevIntegrityDecoder();
  },
};

export type DeviceCheck = 'passed' | 'failed' | 'unavailable';

const NONCE_TTL_MS = 5 * 60_000;

/**
 * Device attestation (spec §6: root/emulator detection + Play Integrity). Rooted phones, emulators and modified apps
 * get no MEETS_DEVICE_INTEGRITY / PLAY_RECOGNIZED from Google, so this one check covers all three.
 *
 * Nonces are stateless: random + expiry + HMAC over the subject ("login:<phone>:<device>" or "online:<userId>"),
 * so a token is only good for the login or driver it was requested for, for 5 minutes.
 */
@Injectable()
export class IntegrityService {
  private readonly key: Buffer;

  constructor(
    private readonly decoder: IntegrityDecoder,
    @Inject(CONFIG) private readonly config: Config,
  ) {
    this.key = createHmac('sha256', config.JWT_SECRET)
      .update('integrity-nonce-v1')
      .digest();
  }

  nonce(subject: string, now = Date.now()) {
    const body = `${now + NONCE_TTL_MS}.${randomBytes(16).toString('base64url')}`;
    return Buffer.from(`${body}.${this.mac(subject, body)}`).toString(
      'base64url',
    );
  }

  // shortcut: a nonce isn't marked used, so the same token can be replayed for its own subject within 5 minutes.
  // That gains an attacker nothing (it needed a passing device for that same login/driver); add a used-nonce table
  // if tokens ever get bound to single actions.
  async check(
    subject: string,
    token: string | undefined,
  ): Promise<DeviceCheck> {
    if (!token) return 'failed'; // the app couldn't attest: no Play services, emulator, or a modified client
    const packageName = this.config.ANDROID_PACKAGE_NAME;
    let p: IntegrityPayload | null;
    try {
      p = await this.decoder.decode(token, packageName);
    } catch (e) {
      if (e instanceof IntegrityUnavailable) return 'unavailable';
      throw e;
    }
    const r = p?.requestDetails;
    const ok =
      !!p &&
      r?.requestPackageName === packageName &&
      !!r.nonce &&
      this.validNonce(subject, r.nonce) &&
      Math.abs(Date.now() - Number(r.timestampMillis)) < NONCE_TTL_MS &&
      p.appIntegrity?.appRecognitionVerdict === 'PLAY_RECOGNIZED' &&
      !!p.deviceIntegrity?.deviceRecognitionVerdict?.includes(
        'MEETS_DEVICE_INTEGRITY',
      );
    return ok ? 'passed' : 'failed';
  }

  private validNonce(subject: string, nonce: string) {
    const [expires, rand, mac] = Buffer.from(nonce, 'base64url')
      .toString('utf8')
      .split('.');
    if (!expires || !rand || !mac || Number(expires) < Date.now()) return false;
    const expected = Buffer.from(this.mac(subject, `${expires}.${rand}`));
    const given = Buffer.from(mac);
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  private mac(subject: string, body: string) {
    return createHmac('sha256', this.key)
      .update(`${subject}|${body}`)
      .digest('base64url');
  }
}
