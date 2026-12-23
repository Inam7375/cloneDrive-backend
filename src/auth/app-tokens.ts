import type { Provider } from '@nestjs/common';
import { AuthenticationEvents, AuthenticationStorage, type JwtSignerOptions, type MfaService, type RefreshTokenOptions, TokenService } from '@nestjs/authentication';
import { CONFIG, type Config } from '../config.js';

/** Access and refresh token lifetimes for the app; the dashboard uses cookie sessions instead. */
export const appTokenOptions = (jwtSecret: string): { accessToken: JwtSignerOptions; refreshToken: RefreshTokenOptions } => ({
  accessToken: { key: jwtSecret, ttl: '15m' },
  refreshToken: { ttl: '30d', absoluteTtl: '90d' },
});

// The authenticator is a dashboard-only factor: never asked for here.
const NO_APP_MFA = { isEnrolled: () => Promise.resolve(false) } as unknown as MfaService;

/**
 * The app's TokenService (inject APP_TOKENS). The module's own one asks every user with a confirmed authenticator (staff) for a TOTP
 * code before issuing anything, which locked staff out of the rider/driver app. App bearer tokens never reach staff
 * routes (those need a dashboard session with `mfa: 'verified'`), so the second factor adds nothing here.
 * Same storage and keys: refresh, revoke and verification still go through the module's TokenService.
 */
export const APP_TOKENS = Symbol('APP_TOKENS');
export const appTokensProvider: Provider = {
  provide: APP_TOKENS,
  inject: [AuthenticationStorage, AuthenticationEvents, CONFIG],
  useFactory: (storage: AuthenticationStorage, events: AuthenticationEvents, config: Config) =>
    new TokenService(storage, appTokenOptions(config.JWT_SECRET), events, NO_APP_MFA),
};
