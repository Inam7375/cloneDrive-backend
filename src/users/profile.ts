import { Body, ConflictException, Controller, Get, Injectable, Module, Put } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../db/database.js';
import { driverApplications, users } from '../db/schema.js';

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

  /** Sign-up's Terms step: records the current version and when. */
  @Put('terms')
  terms(@CurrentUser('id') userId: string, @Body({ schema: termsSchema }) _body: z.infer<typeof termsSchema>) {
    return this.profile.acceptTerms(userId);
  }
}

@Module({ controllers: [ProfileController], providers: [ProfileService] })
export class ProfileModule {}
