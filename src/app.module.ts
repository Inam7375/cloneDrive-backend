import { Controller, Get, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { AuthenticationModule, Public } from '@nestjs/authentication';
import { DrizzleModule } from '@nestjs/drizzle';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { drizzle } from 'drizzle-orm/node-postgres';
import { AuthModule } from './auth/auth.module.js';
import { CommonModule } from './common/common.module.js';
import { loadConfig } from './config.js';
import { DriversModule } from './drivers/drivers.module.js';
import { RidesModule } from './rides/rides.module.js';
import { FeesModule } from './fees/fees.module.js';
import { SosModule } from './sos/sos.module.js';
import { NavigationModule } from './navigation/navigation.module.js';
import { ScheduleModule } from '@nestjs/schedule';
import { PushModule } from './push/push.js';
import { ProfileModule } from './users/profile.js';
import { PhotosModule } from './users/photos.js';
import { PlacesModule } from './users/places.js';
import { OpsModule } from './admin/ops.js';
import { SupportModule } from './support/support.js';
import { SettingsModule } from './admin/settings.js';
import { StaffModule } from './admin/staff.js';
import { AuditModule } from './admin/audit.js';

@Public()
@Controller('health')
class HealthController {
  @Get()
  check() {
    return { status: 'ok' };
  }
}

@Module({
  imports: [
    // Migrations run as a release step (`npx drizzle-kit migrate`), not at startup.
    DrizzleModule.forRootAsync({ useFactory: () => ({ db: drizzle({ connection: loadConfig().DATABASE_URL }) }) }),
    // Refresh tokens rotate on every use; reuse of a spent one revokes that device's whole session.
    AuthenticationModule.forRootAsync({
      useFactory: () => {
        const config = loadConfig();
        return {
          accessToken: { key: config.JWT_SECRET, ttl: '15m' },
          refreshToken: { ttl: '30d', absoluteTtl: '90d' },
          // Dashboard staff (spec §6): cookie session, signed out after 30 min idle, at most a 12 h shift.
          session: { absoluteTtl: '12h', idleTtl: '30m', trustedOrigins: [config.DASHBOARD_ORIGIN] },
          mfa: { encryption: { keys: [config.MFA_ENCRYPTION_KEY] }, issuer: 'Ride Dashboard', pendingTtl: '5m' },
        };
      },
    }),
    CommonModule,
    PushModule,
    ProfileModule,
    PhotosModule,
    PlacesModule,
    AuthModule,
    // shortcut: in-memory rate-limit counters, per instance; move to Redis storage before running 2+ instances.
    ThrottlerModule.forRoot([{ ttl: 60_000, limit: 100 }]),
    ScheduleModule.forRoot(),
    DriversModule,
    RidesModule,
    FeesModule,
    SosModule,
    NavigationModule,
    OpsModule,
    SupportModule,
    SettingsModule,
    StaffModule,
    AuditModule,
  ],
  controllers: [HealthController],
  providers: [ThrottlerGuard, { provide: APP_GUARD, useExisting: ThrottlerGuard }],
})
export class AppModule {}
