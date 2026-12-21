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
import { FirebaseAuthService } from './firebase-auth.service.js';
import { OtpService } from './otp.service.js';
import { PasswordAuthService } from './password-auth.service.js';
import { pkMobile } from './phone.js';
import { RefreshTokenDbStore } from './refresh-token.store.js';

export { pkMobile };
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
// A Firebase ID token is ~1 KB; the cap only stops huge bodies.
const firebaseSchema = z.strictObject({ idToken: z.string().min(1).max(4096), deviceId, integrityToken });
const password = z.string().min(8, 'must be at least 8 characters').max(128);
const passwordSignInSchema = z.strictObject({ phone: pkMobile, password, deviceId, integrityToken });
// Sign-up and "Forgot password": a fresh code proves the phone, by our SMS or by Firebase.
const setPasswordSchema = z.union([
  z.strictObject({ phone: pkMobile, code: z.string().regex(/^\d{6}$/, 'must be 6 digits'), password, deviceId, integrityToken }),
  z.strictObject({ idToken: z.string().min(1).max(4096), password, deviceId, integrityToken }),
]);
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
    private readonly firebase: FirebaseAuthService,
    private readonly passwords: PasswordAuthService,
    private readonly tokens: TokenService,
    private readonly integrity: IntegrityService,
  ) {}

  /**
   * Firebase phone sign-in, step 1 (before the app asks Firebase for the SMS): the Play Integrity nonce for this
   * number and device. Sends nothing, so it can't be used to spend SMS.
   */
  @Post(['start', 'firebase/start'])
  @HttpCode(200)
  @Throttle({ default: { limit: 30, ttl: 600_000 } })
  start(@Body({ schema: requestSchema }) body: z.infer<typeof requestSchema>) {
    return { integrityNonce: this.integrity.nonce(`login:${body.phone}:${body.deviceId}`) };
  }

  /** Step 2: the Firebase ID token from a code typed in the last 5 minutes, once, for our token pair. */
  @Post('firebase')
  @HttpCode(200)
  @Throttle({ default: { limit: 30, ttl: 600_000 } })
  async firebaseSignIn(@Body({ schema: firebaseSchema }) body: z.infer<typeof firebaseSchema>) {
    const { phone, pair } = await this.firebase.signIn(body.idToken, body.deviceId);
    // Same rule as otp/verify: never blocks sign-in; riders are warned, drivers are checked again when going online.
    const deviceCheck = await this.integrity.check(`login:${phone}:${body.deviceId}`, body.integrityToken);
    return { ...pair, deviceCheck };
  }

  /** Phone + password. 5 wrong tries lock that number for 15 minutes (429). */
  @Post('password')
  @HttpCode(200)
  @Throttle({ default: { limit: 30, ttl: 600_000 } })
  async passwordSignIn(@Body({ schema: passwordSignInSchema }) body: z.infer<typeof passwordSignInSchema>) {
    const pair = await this.passwords.signIn(body.phone, body.password, body.deviceId);
    const deviceCheck = await this.integrity.check(`login:${body.phone}:${body.deviceId}`, body.integrityToken);
    return { ...pair, deviceCheck };
  }

  /** Sets the password (sign-up or reset) after a fresh code; signs every other device out and this one in. */
  @Post('password/set')
  @HttpCode(200)
  @Throttle({ default: { limit: 30, ttl: 600_000 } })
  async setPassword(@Body({ schema: setPasswordSchema }) body: z.infer<typeof setPasswordSchema>) {
    const proof = 'idToken' in body ? { idToken: body.idToken } : { phone: body.phone, code: body.code };
    const { phone, pair } = await this.passwords.setPassword(proof, body.password, body.deviceId);
    const deviceCheck = await this.integrity.check(`login:${phone}:${body.deviceId}`, body.integrityToken);
    return { ...pair, deviceCheck };
  }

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
