import { HttpException, HttpStatus, Injectable, UnauthorizedException } from '@nestjs/common';
import { PasswordHasher } from '@nestjs/authentication';
import { InjectDrizzle } from '@nestjs/drizzle';
import { eq, sql } from 'drizzle-orm';
import type { Database } from '../db/database.js';
import { signInFailures, users } from '../db/schema.js';
import { FirebaseAuthService } from './firebase-auth.service.js';
import { OtpService } from './otp.service.js';
import { RefreshTokenDbStore } from './refresh-token.store.js';

export const MAX_FAILS = 5;
export const LOCK_MS = 15 * 60_000;
const WRONG = 'Wrong phone number or password';
const LOCKED = 'Too many wrong passwords. Try again in 15 minutes, or reset your password.';

/** Proof that the caller owns the phone right now: our SMS code, or a fresh Firebase phone sign-in. */
export type PhoneProof = { phone: string; code: string } | { idToken: string };

/**
 * Phone + password sign-in (owner decision, 22 Dec 2026). The SMS/Firebase code is needed only to set the password:
 * at sign-up and on "Forgot password".
 */
@Injectable()
export class PasswordAuthService {
  constructor(
    @InjectDrizzle() private readonly db: Database,
    private readonly hasher: PasswordHasher,
    private readonly otp: OtpService,
    private readonly firebase: FirebaseAuthService,
    private readonly sessions: RefreshTokenDbStore,
  ) {}

  async signIn(phone: string, password: string, deviceId: string) {
    const [lock] = await this.db.select().from(signInFailures).where(eq(signInFailures.phone, phone));
    if (lock?.lockedUntil && lock.lockedUntil > new Date()) throw new HttpException(LOCKED, HttpStatus.TOO_MANY_REQUESTS);
    const [user] = await this.db.select({ passwordHash: users.passwordHash }).from(users).where(eq(users.phone, phone));
    // Always one hash check (a dummy one for unknown numbers), so timing doesn't reveal who has an account.
    if (!(await this.hasher.verify(password, user?.passwordHash ?? undefined))) {
      await this.db
        .insert(signInFailures)
        .values({ phone, fails: 1 })
        .onConflictDoUpdate({
          target: signInFailures.phone,
          // A lock that ran out starts a fresh count.
          set: {
            fails: sql`case when ${signInFailures.lockedUntil} <= now() then 1 else ${signInFailures.fails} + 1 end`,
            lockedUntil: sql`case when ${signInFailures.lockedUntil} <= now() then null
              when ${signInFailures.fails} + 1 >= ${MAX_FAILS} then now() + make_interval(secs => ${LOCK_MS / 1000}) else ${signInFailures.lockedUntil} end`,
            updatedAt: sql`now()`,
          },
        });
      throw new UnauthorizedException(WRONG);
    }
    await this.db.delete(signInFailures).where(eq(signInFailures.phone, phone));
    return this.otp.signIn(phone, deviceId, 'password');
  }

  /**
   * Sign-up and "Forgot password": sets the password after a fresh code, signs every other device out, and signs
   * this one in. Creates the account on first use.
   */
  async setPassword(proof: PhoneProof, password: string, deviceId: string) {
    let phone: string;
    let spend: (() => Promise<void>) | undefined;
    if ('code' in proof) {
      await this.otp.consume(proof.phone, proof.code, deviceId);
      phone = proof.phone;
    } else {
      ({ phone, spend } = await this.firebase.prove(proof.idToken));
    }
    const passwordHash = await this.hasher.hash(password);
    const pair = await this.otp.signIn(phone, deviceId, 'password', async () => {
      await spend?.();
      const [user] = await this.db.update(users).set({ passwordHash }).where(eq(users.phone, phone)).returning({ id: users.id });
      await this.sessions.revokeUserRefreshTokens(user.id); // before the new pair is saved, so it survives
      await this.db.delete(signInFailures).where(eq(signInFailures.phone, phone));
    });
    return { phone, pair };
  }
}
