import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  Ip,
  Post,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import { CurrentUser, MfaService, Public, SessionService, SignInService } from '@nestjs/authentication';
import type { Response } from 'express';
import { InjectDrizzle } from '@nestjs/drizzle';
import { Throttle } from '@nestjs/throttler';
import { and, eq, gt, ne } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Database } from '../db/database.js';
import { auditLog, STAFF_ROLES, staffInvites, users } from '../db/schema.js';
import { sha256 } from '../rides/share.service.js';
import { pkMobile } from './auth.controllers.js';
import { Staff, type User } from './auth.js';
import { OtpService } from './otp.service.js';

const deviceId = z.string().regex(/^[A-Za-z0-9_-]{8,128}$/, 'invalid device id');
const requestSchema = z.strictObject({ phone: pkMobile, deviceId });
const signInSchema = z.strictObject({ phone: pkMobile, deviceId, code: z.string().regex(/^\d{6}$/, 'must be 6 digits') });
const enrollSchema = z.strictObject({ ticket: z.string().regex(/^[A-Za-z0-9_-]{43}$/), code: z.string().regex(/^\d{6}$/, 'must be 6 digits') });
const mfaSchema = z.union([
  z.strictObject({ code: z.string().regex(/^\d{6}$/, 'must be 6 digits') }),
  z.strictObject({ recoveryCode: z.string().min(8).max(64) }),
]);

/**
 * Dashboard sign-in: SMS code (first factor) → authenticator-app code (second) → session cookie.
 * Staff accounts are added by an admin (dashboard Staff screen, or `npm run staff` for the first admin); the person's
 * first sign-in within 24 h sets up their authenticator and signs them in.
 */
@Controller('staff/auth')
export class StaffAuthController {
  constructor(
    @InjectDrizzle() private readonly db: Database,
    private readonly otp: OtpService,
    private readonly signIns: SignInService,
    private readonly mfa: MfaService,
    private readonly sessions: SessionService,
  ) {}

  @Public()
  @Post('otp/request')
  @HttpCode(202)
  @Throttle({ default: { limit: 10, ttl: 600_000 } })
  async request(@Body({ schema: requestSchema }) body: z.infer<typeof requestSchema>, @Ip() ip: string) {
    // Codes go only to staff numbers, but the answer is the same either way: this can't list staff.
    const [staff] = await this.db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.phone, body.phone), ne(users.role, 'user')));
    if (staff) await this.otp.request(body.phone, body.deviceId, ip);
    return { expiresInSeconds: 120 };
  }

  /** SMS code right: a pending session (5 min) that is good for nothing until the authenticator code. */
  @Public()
  @Post('sign-in')
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 600_000 } })
  async signIn(@Body({ schema: signInSchema }) body: z.infer<typeof signInSchema>) {
    await this.otp.consume(body.phone, body.code, body.deviceId);
    const [staff] = await this.db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.phone, body.phone), ne(users.role, 'user')));
    if (!staff) throw new UnauthorizedException('Invalid or expired code');
    // Without a confirmed authenticator signIn() would give a full session: never call it then. With an admin's
    // invite, set one up instead (a ticket ties this SMS-proven sign-in to the code that confirms it).
    if (!(await this.mfa.isEnrolled(staff.id))) {
      const ticket = randomBytes(32).toString('base64url');
      const [invite] = await this.db
        .update(staffInvites)
        .set({ ticketHash: sha256(ticket), ticketExpiresAt: new Date(Date.now() + 10 * 60_000) })
        .where(and(eq(staffInvites.userId, staff.id), gt(staffInvites.expiresAt, new Date())))
        .returning({ userId: staffInvites.userId });
      if (!invite) throw new ForbiddenException('Your authenticator is not set up. Ask an admin.');
      const { uri } = await this.mfa.enroll(staff.id, body.phone);
      return { next: 'enroll', ticket, uri };
    }
    await this.signIns.signIn(staff.id, { method: 'otp' });
    return { next: 'mfa' };
  }

  /**
   * First sign-in after an invite: a code from the new authenticator confirms it. That code plus the SMS code behind
   * the ticket are both factors, so this signs the person in (a verified session) and shows recovery codes once.
   */
  @Public()
  @Post('enroll')
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 600_000 } })
  async enroll(
    @Body({ schema: enrollSchema }) body: z.infer<typeof enrollSchema>,
    @Ip() ip: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    const now = new Date();
    const [invite] = await this.db
      .select({ userId: staffInvites.userId })
      .from(staffInvites)
      .where(and(eq(staffInvites.ticketHash, sha256(body.ticket)), gt(staffInvites.ticketExpiresAt, now), gt(staffInvites.expiresAt, now)));
    if (!invite) throw new UnauthorizedException('This setup expired. Start again.');
    const userId = invite.userId;
    if (!(await this.mfa.confirm(userId, body.code))) throw new UnauthorizedException('Wrong code. Check the time on your phone and try again.');
    await this.db.delete(staffInvites).where(eq(staffInvites.userId, userId));
    const recoveryCodes = await this.mfa.generateRecoveryCodes(userId);

    const pending = await this.signIns.signIn(userId, { method: 'otp' }); // enrolled now: a pending session
    const verified = await this.sessions.rotate(pending.session, { mfa: 'verified' });
    if (!verified) throw new UnauthorizedException('Sign-in expired. Start again.');
    res.setHeader('set-cookie', verified.cookie); // replaces the pending cookie signIn() set
    await this.db.insert(auditLog).values([
      { actorId: userId, action: 'staff.authenticator_set', target: `user:${userId}`, ip },
      { actorId: userId, action: 'staff.signed_in', target: `user:${userId}`, ip },
    ]);
    return { recoveryCodes, me: await this.me(userId) };
  }

  @Public()
  @Post('mfa')
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 600_000 } })
  async completeMfa(@Body({ schema: mfaSchema }) body: z.infer<typeof mfaSchema>, @Ip() ip: string) {
    const done = await this.signIns.completeMfa(body);
    if (!done) throw new UnauthorizedException('Wrong code, or the sign-in expired. Start again.');
    const userId = done.session.userId;
    await this.db.insert(auditLog).values({
      actorId: userId,
      action: 'recoveryCode' in body ? 'staff.signed_in_recovery_code' : 'staff.signed_in',
      target: `user:${userId}`,
      ip,
    });
    return this.me(userId);
  }

  @Public()
  @Post('sign-out')
  @HttpCode(204)
  async signOut() {
    await this.signIns.signOut();
  }

  @Get('me')
  @Staff(...STAFF_ROLES)
  me(@CurrentUser('id') userId: User['id']) {
    return this.db
      .select({ id: users.id, role: users.role, name: users.name })
      .from(users)
      .where(eq(users.id, userId))
      .then(([me]) => me);
  }
}
