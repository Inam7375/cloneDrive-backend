import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Ip,
  Param,
  Post,
} from '@nestjs/common';
import { CurrentUser, Public, TokenService } from '@nestjs/authentication';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import { IntegrityService } from '../integrity/integrity.js';
import { OtpService } from './otp.service.js';
import { RefreshTokenDbStore } from './refresh-token.store.js';

// Accepts 03XXXXXXXXX, 923XXXXXXXXX or +923XXXXXXXXX (spaces/dashes allowed); always stored as +923XXXXXXXXX.
export const pkMobile = z
  .string()
  .transform((v) => v.replace(/[\s-]/g, ''))
  .pipe(
    z
      .string()
      .regex(/^(?:\+92|92|0)3\d{9}$/, 'must be a Pakistani mobile number'),
  )
  .transform((v) => `+92${v.slice(-10)}`);
const deviceId = z
  .string()
  .regex(/^[A-Za-z0-9_-]{8,128}$/, 'invalid device id');

const requestSchema = z.strictObject({ phone: pkMobile, deviceId });
// Play Integrity token for the nonce from otp/request. Optional: a missing one is a failed device check, not an error.
export const integrityToken = z.string().min(1).max(10_000).optional();
const verifySchema = z.strictObject({
  phone: pkMobile,
  deviceId,
  code: z.string().regex(/^\d{6}$/, 'must be 6 digits'),
  integrityToken,
});
const refreshSchema = z.strictObject({
  refreshToken: z.string().min(1).max(512),
});

// Per-IP limits are loose on purpose: many Pakistani mobile users share one carrier IP (CGNAT).
// The real limits are per phone number and per device, in OtpService.
@Public()
@Controller('auth')
export class AuthController {
  constructor(
    private readonly otp: OtpService,
    private readonly tokens: TokenService,
    private readonly integrity: IntegrityService,
  ) {}

  @Post('otp/request')
  @HttpCode(202)
  @Throttle({ default: { limit: 30, ttl: 600_000 } })
  async request(
    @Body({ schema: requestSchema }) body: z.infer<typeof requestSchema>,
    @Ip() ip: string,
  ) {
    const sent = await this.otp.request(body.phone, body.deviceId, ip);
    return {
      ...sent,
      integrityNonce: this.integrity.nonce(
        `login:${body.phone}:${body.deviceId}`,
      ),
    };
  }

  @Post('otp/verify')
  @HttpCode(200)
  @Throttle({ default: { limit: 30, ttl: 600_000 } })
  async verify(
    @Body({ schema: verifySchema }) body: z.infer<typeof verifySchema>,
  ) {
    const pair = await this.otp.verify(body.phone, body.code, body.deviceId);
    // Checked after the code (no Google quota spent on wrong codes). Never blocks sign-in: riders are only warned,
    // drivers are blocked when they go online (spec §6).
    const deviceCheck = await this.integrity.check(
      `login:${body.phone}:${body.deviceId}`,
      body.integrityToken,
    );
    return { ...pair, deviceCheck };
  }

  /** New access + refresh pair. A refresh token works once; reusing one signs that device out. */
  @Post('token/refresh')
  @HttpCode(200)
  refresh(
    @Body({ schema: refreshSchema }) body: z.infer<typeof refreshSchema>,
  ) {
    return this.tokens.refresh(body.refreshToken);
  }

  @Post('logout')
  @HttpCode(204)
  async logout(
    @Body({ schema: refreshSchema }) body: z.infer<typeof refreshSchema>,
  ) {
    await this.tokens.revoke(body.refreshToken); // same answer for unknown tokens
  }
}

@Controller('auth/sessions')
export class SessionsController {
  constructor(private readonly store: RefreshTokenDbStore) {}

  @Get()
  list(@CurrentUser('id') userId: string) {
    return this.store.listSessions(userId);
  }

  @Delete(':sessionId')
  @HttpCode(204)
  revoke(
    @CurrentUser('id') userId: string,
    @Param('sessionId', { schema: z.string().min(1).max(128) })
    sessionId: string,
  ) {
    return this.store.revokeSession(userId, sessionId);
  }
}
