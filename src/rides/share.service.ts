import { ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, count, eq, inArray, or } from 'drizzle-orm';
import { createHash, randomBytes } from 'node:crypto';
import { CONFIG, type Config } from '../config.js';
import type { Database } from '../db/database.js';
import { tripShares, trips } from '../db/schema.js';

const ACTIVE = ['driver_assigned', 'driver_arrived', 'in_progress'] as const;
const MAX_LINKS = 5; // per person per trip

export const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');

/** "Share my trip": a live tracking link for family, the same page as SOS links (`/t/<token>`). */
@Injectable()
export class ShareService {
  constructor(
    @InjectDrizzle() private readonly db: Database,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  async create(userId: string, tripId: string) {
    const [trip] = await this.db
      .select({ id: trips.id })
      .from(trips)
      .where(
        and(
          eq(trips.id, tripId),
          or(eq(trips.riderId, userId), eq(trips.driverId, userId)),
          inArray(trips.status, [...ACTIVE]),
        ),
      );
    if (!trip) throw new NotFoundException('No active trip of yours with this id');
    const [{ n }] = await this.db
      .select({ n: count() })
      .from(tripShares)
      .where(and(eq(tripShares.tripId, tripId), eq(tripShares.createdBy, userId)));
    if (n >= MAX_LINKS) throw new ConflictException('You have already shared this trip 5 times');
    const token = randomBytes(32).toString('base64url'); // 43 chars, like SOS links
    await this.db.insert(tripShares).values({ tokenHash: sha256(token), tripId, createdBy: userId });
    return { url: new URL(`/t/${token}`, this.config.TRACKING_BASE_URL).toString() };
  }
}
