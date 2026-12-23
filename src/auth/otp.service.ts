import { HttpException, HttpStatus, Inject, Injectable, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, desc, eq, gt, isNull, lt, or, sql } from 'drizzle-orm';
import { randomInt, timingSafeEqual } from 'node:crypto';
import { FieldCipher } from '../common/field-cipher.js';
import type { Database } from '../db/database.js';
import { otpChallenges, users } from '../db/schema.js';
import type { TokenService } from '@nestjs/authentication';
import { APP_TOKENS } from './app-tokens.js';
import { SmsSender } from './sms-sender.js';

export const OTP_TTL_MS = 2 * 60_000;
export const MAX_ATTEMPTS = 5; // per code; after that the code is dead and a new one must be requested
const RESEND_GAP_MS = 60_000;
const MAX_PER_PHONE_PER_HOUR = 5; // with MAX_ATTEMPTS: at most 25 guesses per number per hour
const MAX_PER_DEVICE_PER_HOUR = 10;

@Injectable()
export class OtpService {
  constructor(
    @InjectDrizzle() private readonly db: Database,
    private readonly cipher: FieldCipher,
    private readonly sms: SmsSender,
    @Inject(APP_TOKENS) private readonly tokens: TokenService,
  ) {}

  /** Same answer whether or not the number has an account, so this route can't be used to find users. */
  async request(phone: string, deviceId: string, ip: string | undefined) {
    const now = Date.now();
    const recent = await this.db
      .select({ phone: otpChallenges.phone, createdAt: otpChallenges.createdAt })
      .from(otpChallenges)
      .where(
        and(
          or(eq(otpChallenges.phone, phone), eq(otpChallenges.deviceId, deviceId)),
          gt(otpChallenges.createdAt, new Date(now - 3_600_000)),
        ),
      );
    const forPhone = recent.filter((c) => c.phone === phone);
    if (
      forPhone.some((c) => c.createdAt.getTime() > now - RESEND_GAP_MS) ||
      forPhone.length >= MAX_PER_PHONE_PER_HOUR ||
      recent.length - forPhone.length >= MAX_PER_DEVICE_PER_HOUR
    ) {
      throw new HttpException('Too many codes requested. Try again later.', HttpStatus.TOO_MANY_REQUESTS);
    }

    const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
    // A new code replaces any earlier one for this number.
    await this.db
      .update(otpChallenges)
      .set({ consumedAt: new Date(now) })
      .where(and(eq(otpChallenges.phone, phone), isNull(otpChallenges.consumedAt)));
    const [challenge] = await this.db
      .insert(otpChallenges)
      .values({ phone, deviceId, ip, codeHash: this.hashCode(phone, code), expiresAt: new Date(now + OTP_TTL_MS) })
      .returning({ id: otpChallenges.id });

    try {
      await this.sms.send(phone, `Your sign-in code is ${code}. It expires in 2 minutes. Never share it with anyone.`);
    } catch {
      await this.db.delete(otpChallenges).where(eq(otpChallenges.id, challenge.id));
      throw new ServiceUnavailableException('Could not send the code. Try again.');
    }
    return { expiresInSeconds: OTP_TTL_MS / 1000 };
  }

  /** Signs in (creating the account on first sign-in) and returns an access + refresh token pair. */
  async verify(phone: string, code: string, deviceId: string) {
    await this.consume(phone, code, deviceId);
    return this.signIn(phone, deviceId, 'otp');
  }

  /** Tokens for a phone number that was just proven (our SMS code or Firebase), creating the account on first use. */
  async signIn(phone: string, deviceId: string, method: 'otp' | 'firebase' | 'password', beforeIssue?: () => Promise<void>) {
    const [created] = await this.db.insert(users).values({ phone }).onConflictDoNothing().returning({ id: users.id });
    const user = created ?? (await this.db.select({ id: users.id }).from(users).where(eq(users.phone, phone)))[0];
    return this.tokens.issue(user.id, { claims: { did: deviceId }, method, beforeIssue });
  }

  /** Checks and uses up the code (once, counted against the attempt limit); throws 401 when it doesn't match. */
  async consume(phone: string, code: string, deviceId: string) {
    const invalid = new UnauthorizedException('Invalid or expired code');
    const [challenge] = await this.db
      .select({ id: otpChallenges.id, codeHash: otpChallenges.codeHash })
      .from(otpChallenges)
      .where(
        and(
          eq(otpChallenges.phone, phone),
          eq(otpChallenges.deviceId, deviceId), // a code works only on the device that asked for it
          isNull(otpChallenges.consumedAt),
          gt(otpChallenges.expiresAt, new Date()),
        ),
      )
      .orderBy(desc(otpChallenges.createdAt))
      .limit(1);
    if (!challenge) throw invalid;

    // Count the guess before checking it, in one conditional write, so parallel guesses can't exceed the limit.
    const counted = await this.db
      .update(otpChallenges)
      .set({ attempts: sql`${otpChallenges.attempts} + 1` })
      .where(and(eq(otpChallenges.id, challenge.id), lt(otpChallenges.attempts, MAX_ATTEMPTS)))
      .returning({ id: otpChallenges.id });
    if (!counted.length) throw invalid;

    const expected = Buffer.from(challenge.codeHash, 'hex');
    const given = Buffer.from(this.hashCode(phone, code), 'hex');
    if (!timingSafeEqual(expected, given)) throw invalid;

    const consumed = await this.db
      .update(otpChallenges)
      .set({ consumedAt: new Date() })
      .where(and(eq(otpChallenges.id, challenge.id), isNull(otpChallenges.consumedAt)))
      .returning({ id: otpChallenges.id });
    if (!consumed.length) throw invalid; // the same code was used in a parallel request
  }

  private hashCode(phone: string, code: string) {
    return this.cipher.hash(`otp:${phone}:${code}`);
  }
}
