import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  HttpCode,
  Injectable,
  Ip,
  Module,
  NotFoundException,
  Param,
  Put,
} from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, asc, eq, gt } from 'drizzle-orm';
import { z } from 'zod';
import { Staff } from '../auth/auth.js';
import type { Database } from '../db/database.js';
import { auditLog, fareConfig, feeConfig, VEHICLE_TYPES } from '../db/schema.js';
import { addDays, shiftDateOf } from '../fees/fee-rules.js';

const pkr = z.number().int().min(0).max(100_000);
const effectiveFrom = z.iso.date();

export const feeTiersSchema = z
  .strictObject({ vehicleType: z.enum(VEHICLE_TYPES), halfThreshold: pkr, halfFee: pkr, fullThreshold: pkr, fullFee: pkr, effectiveFrom })
  .refine((t) => t.halfThreshold > 0 && t.halfThreshold < t.fullThreshold, 'The first step must be below the second')
  .refine((t) => t.halfFee > 0 && t.halfFee < t.fullFee, 'The first fee must be below the second')
  .refine((t) => t.halfFee < t.halfThreshold && t.fullFee < t.fullThreshold, 'A fee must be less than the earnings that trigger it');

export const fareRatesSchema = z
  .strictObject({ vehicleType: z.enum(VEHICLE_TYPES), base: pkr, perKm: pkr, perMin: pkr, minimum: pkr, effectiveFrom })
  .refine((r) => r.perKm > 0 && r.minimum > 0, 'Per-km rate and minimum must be above zero');

type Kind = 'fees' | 'fares';
const TABLE = { fees: feeConfig, fares: fareConfig } as const;

/**
 * The daily fee tiers and suggested-fare rates (spec 2.3, fixed business rules): admin only, owner's decision.
 * A change is a new row from a future shift day, so bills and fares already given never change; a future row can be
 * replaced or withdrawn until its day starts. Every change is audit-logged with the values.
 */
@Injectable()
export class SettingsService {
  constructor(@InjectDrizzle() private readonly db: Database) {}

  async all(now = new Date()) {
    const [fees, fares] = await Promise.all([
      this.db.select().from(feeConfig).orderBy(asc(feeConfig.vehicleType), asc(feeConfig.effectiveFrom)),
      this.db.select().from(fareConfig).orderBy(asc(fareConfig.vehicleType), asc(fareConfig.effectiveFrom)),
    ]);
    return { today: shiftDateOf(now), fees, fares };
  }

  async save(staff: { id: string; ip: string | undefined }, kind: Kind, values: z.infer<typeof feeTiersSchema> | z.infer<typeof fareRatesSchema>, now = new Date()) {
    const today = shiftDateOf(now);
    if (values.effectiveFrom <= today || values.effectiveFrom > addDays(today, 366)) {
      throw new BadRequestException(`Pick a shift day after today (${today}), within a year`);
    }
    const table = TABLE[kind];
    const { vehicleType, effectiveFrom, ...rates } = values;
    return this.db.transaction(async (tx) => {
      const [row] = await tx
        .insert(table)
        .values(values as never)
        .onConflictDoUpdate({ target: [table.vehicleType, table.effectiveFrom], set: rates as never })
        .returning();
      await tx.insert(auditLog).values({
        actorId: staff.id,
        action: `settings.${kind}.saved`,
        target: `${kind}:${vehicleType}:${effectiveFrom}`,
        details: JSON.stringify(rates),
        ip: staff.ip,
      });
      return row;
    });
  }

  async withdraw(staff: { id: string; ip: string | undefined }, kind: Kind, id: number, now = new Date()) {
    const table = TABLE[kind];
    return this.db.transaction(async (tx) => {
      const [gone] = await tx
        .delete(table)
        .where(and(eq(table.id, id), gt(table.effectiveFrom, shiftDateOf(now))))
        .returning();
      if (!gone) {
        const [exists] = await tx.select({ id: table.id }).from(table).where(eq(table.id, id));
        if (!exists) throw new NotFoundException();
        throw new ConflictException('Only a change that has not started yet can be withdrawn');
      }
      await tx.insert(auditLog).values({
        actorId: staff.id,
        action: `settings.${kind}.withdrawn`,
        target: `${kind}:${gone.vehicleType}:${gone.effectiveFrom}`,
        ip: staff.ip,
      });
    });
  }
}

const kind = { schema: z.enum(['fees', 'fares']) };

@Controller('admin/settings')
@Staff() // admin only
export class SettingsController {
  constructor(private readonly settings: SettingsService) {}

  @Get()
  all() {
    return this.settings.all();
  }

  @Put('fees')
  fees(@CurrentUser('id') staffId: string, @Ip() ip: string, @Body({ schema: feeTiersSchema }) body: z.infer<typeof feeTiersSchema>) {
    return this.settings.save({ id: staffId, ip }, 'fees', body);
  }

  @Put('fares')
  fares(@CurrentUser('id') staffId: string, @Ip() ip: string, @Body({ schema: fareRatesSchema }) body: z.infer<typeof fareRatesSchema>) {
    return this.settings.save({ id: staffId, ip }, 'fares', body);
  }

  @Delete(':kind/:id')
  @HttpCode(204)
  withdraw(
    @CurrentUser('id') staffId: string,
    @Ip() ip: string,
    @Param('kind', kind) k: Kind,
    @Param('id', { schema: z.coerce.number().int().positive() }) id: number,
  ) {
    return this.settings.withdraw({ id: staffId, ip }, k, id);
  }
}

@Module({ controllers: [SettingsController], providers: [SettingsService] })
export class SettingsModule {}
