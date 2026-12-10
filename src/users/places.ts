import { Body, Controller, Get, Injectable, Module, Put } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { InjectDrizzle } from '@nestjs/drizzle';
import { asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { FieldCipher } from '../common/field-cipher.js';
import type { Database } from '../db/database.js';
import { savedPlaces } from '../db/schema.js';

const place = z.strictObject({
  kind: z.enum(['home', 'work', 'other']),
  name: z.string().trim().min(1).max(40),
  address: z.string().trim().max(200).default(''),
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

export const placesSchema = z.strictObject({
  places: z
    .array(place)
    .max(10)
    .refine((l) => l.filter((p) => p.kind === 'home').length <= 1, 'only one home')
    .refine((l) => l.filter((p) => p.kind === 'work').length <= 1, 'only one work'),
});
type Place = z.infer<typeof place>;

@Injectable()
export class PlacesService {
  constructor(
    @InjectDrizzle() private readonly db: Database,
    private readonly cipher: FieldCipher,
  ) {}

  async list(userId: string): Promise<Place[]> {
    const rows = await this.db
      .select({ kind: savedPlaces.kind, sealed: savedPlaces.sealed })
      .from(savedPlaces)
      .where(eq(savedPlaces.userId, userId))
      .orderBy(asc(savedPlaces.position));
    return rows.map((r) => ({ kind: r.kind, ...(JSON.parse(this.cipher.decrypt(r.sealed)) as Omit<Place, 'kind'>) }));
  }

  /** Replaces the whole list, in the order given (max 10, one home, one work: enforced by the schema). */
  async set(userId: string, places: Place[]) {
    await this.db.transaction(async (tx) => {
      await tx.delete(savedPlaces).where(eq(savedPlaces.userId, userId));
      if (places.length)
        await tx.insert(savedPlaces).values(
          places.map(({ kind, ...rest }, position) => ({
            userId,
            kind,
            position,
            sealed: this.cipher.encrypt(JSON.stringify(rest)),
          })),
        );
    });
    return this.list(userId);
  }
}

@Controller('me/places')
export class PlacesController {
  constructor(private readonly places: PlacesService) {}

  @Get()
  list(@CurrentUser('id') userId: string) {
    return this.places.list(userId);
  }

  @Put()
  set(@CurrentUser('id') userId: string, @Body({ schema: placesSchema }) body: z.infer<typeof placesSchema>) {
    return this.places.set(userId, body.places);
  }
}

@Module({ controllers: [PlacesController], providers: [PlacesService] })
export class PlacesModule {}
