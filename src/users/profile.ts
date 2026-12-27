import { Body, ConflictException, Controller, Get, Injectable, Module, Put } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../db/database.js';
import { APP_MODES, driverApplications, driverLocations, rideRequests, trips, users } from '../db/schema.js';

export const GENDER_LOCKED = 'Gender can only be set once. Contact support to change it.';
export const GENDER_MISMATCH = 'Gender must match your driver registration.';

export const profileSchema = z.strictObject({
  // Letters in any script (Urdu names too), spaces and . ' - ; no digits or symbols.
  name: z
    .string()
    .trim()
    .regex(/^\p{L}[\p{L}\p{M} .'-]{1,59}$/u, 'must be 2-60 letters'),
  gender: z.enum(['male', 'female']).optional(),
  // Optional and unverified; null removes it. Never used to sign in.
  email: z.email().max(254).toLowerCase().nullable().optional(),
});
export type Profile = z.infer<typeof profileSchema>;

/** The Terms and Conditions version the app must show and send back ("Updated December 2026"). */
export const TERMS_VERSION = '2026-12';
const locationSharingSchema = z.strictObject({ showToDrivers: z.boolean() });
const roleSchema = z.strictObject({ role: z.enum(APP_MODES) });
const termsSchema = z.strictObject({ version: z.literal(TERMS_VERSION, `must be the current version, ${TERMS_VERSION}`) });

@Injectable()
export class ProfileService {
  constructor(@InjectDrizzle() private readonly db: Database) {}

  async get(userId: string) {
    const [me] = await this.db
      .select({
        phone: users.phone,
        name: users.name,
        gender: users.gender,
        email: users.email,
        photoAt: users.photoAt,
        hasPassword: sql<boolean>`${users.passwordHash} is not null`,
        termsVersion: users.termsVersion,
        termsAcceptedAt: users.termsAcceptedAt,
        showLocationToDrivers: users.showLocationToDrivers,
        lastRole: users.lastRole,
      })
      .from(users)
      .where(eq(users.id, userId));
    return me && { ...me, termsAccepted: me.termsVersion === TERMS_VERSION, currentTerms: TERMS_VERSION };
  }

  /** Name can change any time. Gender only goes from unset to set (spec: needed for women-drivers-only). */
  async update(userId: string, { name, gender, email }: Profile) {
    if (gender) {
      const [app] = await this.db
        .select({ gender: driverApplications.gender })
        .from(driverApplications)
        .where(eq(driverApplications.userId, userId));
      if (app && app.gender !== gender) throw new ConflictException(GENDER_MISMATCH);
      // Set only while unset: the WHERE makes a concurrent second set lose, not overwrite.
      const set = await this.db
        .update(users)
        .set({ gender })
        .where(and(eq(users.id, userId), isNull(users.gender)))
        .returning({ id: users.id });
      if (!set.length && (await this.get(userId))?.gender !== gender) throw new ConflictException(GENDER_LOCKED);
    }
    await this.db.update(users).set({ name, email }).where(eq(users.id, userId));
    return this.get(userId);
  }

  async setLocationSharing(userId: string, on: boolean) {
    await this.db.update(users).set({ showLocationToDrivers: on }).where(eq(users.id, userId));
    return this.get(userId);
  }

  /**
   * Switch between passenger and driver mode; the app opens in the last one. Refused mid-trip or with an open ride
   * request. Switching to passenger takes the driver offline, so they get no ride requests while riding.
   */
  async setRole(userId: string, role: (typeof APP_MODES)[number]) {
    const [busy] = await this.db
      .select({ id: trips.id })
      .from(trips)
      .where(
        and(
          or(eq(trips.riderId, userId), eq(trips.driverId, userId)),
          inArray(trips.status, ['driver_assigned', 'driver_arrived', 'in_progress']),
        ),
      )
      .limit(1);
    if (busy) throw new ConflictException('Finish your current trip first');
    if (role === 'driver') {
      const [open] = await this.db
        .select({ id: rideRequests.id })
        .from(rideRequests)
        .where(and(eq(rideRequests.riderId, userId), eq(rideRequests.status, 'open'), gt(rideRequests.expiresAt, new Date())))
        .limit(1);
      if (open) throw new ConflictException('Cancel your ride request first');
    } else {
      await this.db.update(driverLocations).set({ online: false }).where(eq(driverLocations.driverId, userId));
    }
    await this.db.update(users).set({ lastRole: role }).where(eq(users.id, userId));
    return { lastRole: role };
  }

  async acceptTerms(userId: string) {
    await this.db.update(users).set({ termsVersion: TERMS_VERSION, termsAcceptedAt: new Date() }).where(eq(users.id, userId));
    return this.get(userId);
  }
}

@Controller('me/profile')
export class ProfileController {
  constructor(private readonly profile: ProfileService) {}

  @Get()
  get(@CurrentUser('id') userId: string) {
    return this.profile.get(userId);
  }

  @Put()
  update(@CurrentUser('id') userId: string, @Body({ schema: profileSchema }) body: Profile) {
    return this.profile.update(userId, body);
  }

  /** "Show your location to drivers". Off applies to ride requests made after the change. */
  @Put('location-sharing')
  locationSharing(@CurrentUser('id') userId: string, @Body({ schema: locationSharingSchema }) body: z.infer<typeof locationSharingSchema>) {
    return this.profile.setLocationSharing(userId, body.showToDrivers);
  }

  /** Passenger / driver mode switch; GET returns it as lastRole so the app opens on that side. */
  @Put('role')
  role(@CurrentUser('id') userId: string, @Body({ schema: roleSchema }) body: z.infer<typeof roleSchema>) {
    return this.profile.setRole(userId, body.role);
  }

  /** Sign-up's Terms step: records the current version and when. */
  @Put('terms')
  terms(@CurrentUser('id') userId: string, @Body({ schema: termsSchema }) _body: z.infer<typeof termsSchema>) {
    return this.profile.acceptTerms(userId);
  }
}

@Module({ controllers: [ProfileController], providers: [ProfileService] })
export class ProfileModule {}
