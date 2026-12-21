import { Inject, Injectable, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { JwtError, JwtVerifier } from '@nestjs/authentication';
import { InjectDrizzle } from '@nestjs/drizzle';
import { lt } from 'drizzle-orm';
import type { KeyObject } from 'node:crypto';
import { FieldCipher } from '../common/field-cipher.js';
import { CONFIG, type Config } from '../config.js';
import type { Database } from '../db/database.js';
import { firebaseSignIns } from '../db/schema.js';
import { pkMobile } from './phone.js';
import { OtpService } from './otp.service.js';

/** Google's public keys for Firebase ID tokens (cached, refetched on key rotation by JwksClient). */
const FIREBASE_JWKS = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
/** The SMS code must have been typed in the last 5 minutes: a Firebase ID token lives an hour, ours must not. */
export const FRESH_SIGN_IN_MS = 5 * 60_000;

export const FIREBASE_VERIFIER = Symbol('FIREBASE_VERIFIER');

/** Rules from Firebase's "verify ID tokens with a third-party library" guide: RS256, aud = project, iss = securetoken. */
/** `key` replaces Google's key set in tests. */
export function firebaseVerifier(projectId: string, key?: KeyObject) {
  return new JwtVerifier({
    ...(key ? { key } : { jwks: FIREBASE_JWKS }),
    issuer: `https://securetoken.google.com/${projectId}`,
    audience: projectId,
    algorithms: ['RS256'],
    clockTolerance: '30s',
    required: ['exp', 'iat', 'sub', 'auth_time'],
  });
}

export const firebaseVerifierProvider = {
  provide: FIREBASE_VERIFIER,
  inject: [CONFIG],
  useFactory: (c: Config) => (c.FIREBASE_PROJECT_ID ? firebaseVerifier(c.FIREBASE_PROJECT_ID) : null),
};

/**
 * Sign-in with Firebase phone auth: the app proves the number with Firebase (Firebase sends the SMS), then trades
 * the fresh Firebase ID token here, once, for our own access + refresh tokens. Firebase only vouches for the phone;
 * accounts, sessions, device binding and roles stay ours.
 */
@Injectable()
export class FirebaseAuthService {
  constructor(
    @Inject(FIREBASE_VERIFIER) private readonly verifier: JwtVerifier | null,
    @InjectDrizzle() private readonly db: Database,
    private readonly cipher: FieldCipher,
    private readonly otp: OtpService,
  ) {}

  async signIn(idToken: string, deviceId: string) {
    const { phone, spend } = await this.prove(idToken);
    return { phone, pair: await this.otp.signIn(phone, deviceId, 'firebase', spend) };
  }

  /** Checks a fresh Firebase phone sign-in. `spend` uses the token up; call it inside the action it unlocks. */
  async prove(idToken: string) {
    if (!this.verifier) throw new ServiceUnavailableException('Firebase sign-in is not set up on this server');
    const invalid = new UnauthorizedException('Invalid or expired sign-in. Request a new code.');
    const claims = await this.verifier.verify(idToken).catch((error: unknown) => {
      throw error instanceof JwtError ? invalid : error; // Google's keys unreachable stays a 500, not a 401
    });
    const firebase = claims.firebase as { sign_in_provider?: unknown } | undefined;
    if (firebase?.sign_in_provider !== 'phone') throw invalid;
    if (Date.now() - (claims.auth_time as number) * 1000 > FRESH_SIGN_IN_MS) throw invalid;
    const phone = pkMobile.safeParse(claims.phone_number);
    if (!phone.success) throw new UnauthorizedException('Only Pakistani mobile numbers can sign in');

    // Spent inside issue(), after every check: a refused sign-in leaves the token unused.
    const spend = async () => {
      await this.db.delete(firebaseSignIns).where(lt(firebaseSignIns.createdAt, new Date(Date.now() - 3_600_000)));
      const [fresh] = await this.db
        .insert(firebaseSignIns)
        .values({ tokenHash: this.cipher.hash(`firebase:${idToken}`) })
        .onConflictDoNothing()
        .returning({ tokenHash: firebaseSignIns.tokenHash });
      if (!fresh) throw invalid; // already exchanged (replay, or the same request twice)
    };
    return { phone: phone.data, spend };
  }
}
