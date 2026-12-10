import { Body, ConflictException, Controller, Get, Injectable, Module, Put } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, eq, isNull } from 'drizzle-orm';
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
});
export type Profile = z.infer<typeof profileSchema>;

@Injectable()
export class ProfileService {
  constructor(@InjectDrizzle() private readonly db: Database) {}

  async get(userId: string) {
    const [me] = await this.db
      .select({ phone: users.phone, name: users.name, gender: users.gender, photoAt: users.photoAt })
      .from(users)
      .where(eq(users.id, userId));
    return me;
  }

  /** Name can change any time. Gender only goes from unset to set (spec: needed for women-drivers-only). */
  async update(userId: string, { name, gender }: Profile) {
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
    await this.db.update(users).set({ name }).where(eq(users.id, userId));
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
}

@Module({ controllers: [ProfileController], providers: [ProfileService] })
export class ProfileModule {}
