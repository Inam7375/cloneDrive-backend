import { ForbiddenException, Injectable } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, count, eq } from 'drizzle-orm';
import type { Database } from '../db/database.js';
import { driverApplications, trips } from '../db/schema.js';
import { FeesService } from '../fees/fees.service.js';
import { RatingsService } from './ratings.service.js';

export type Tier = 'bronze' | 'silver' | 'gold' | 'platinum';

// Owner rules (22 Dec 2026), best first. A badge only: no perks yet.
const TIERS: { tier: Tier; rides: number; score: number; maxCancel: number }[] = [
  { tier: 'platinum', rides: 500, score: 4.8, maxCancel: 3 },
  { tier: 'gold', rides: 200, score: 4.7, maxCancel: 5 },
  { tier: 'silver', rides: 50, score: 4.5, maxCancel: 10 },
];

/** No ratings yet can't pass a score bar; no recent trips counts as no cancels. */
export function tierOf(rides: number, score: number | null, cancelRate: number | null): Tier {
  const hit = TIERS.find((t) => rides >= t.rides && score !== null && score >= t.score && (cancelRate ?? 0) <= t.maxCancel);
  return hit?.tier ?? 'bronze';
}

@Injectable()
export class RankingService {
  constructor(
    @InjectDrizzle() private readonly db: Database,
    private readonly ratings: RatingsService,
    private readonly fees: FeesService,
  ) {}

  /** The driver's own Ranking screen. Behaviour Score = their rating average. */
  async of(driverId: string) {
    const [driver] = await this.db
      .select({ id: driverApplications.userId })
      .from(driverApplications)
      .where(and(eq(driverApplications.userId, driverId), eq(driverApplications.status, 'approved')));
    if (!driver) throw new ForbiddenException('Only approved drivers have a ranking');
    const [[{ rides }], rating, today] = await Promise.all([
      this.db.select({ rides: count() }).from(trips).where(and(eq(trips.driverId, driverId), eq(trips.status, 'completed'))),
      this.ratings.of([driverId]).then((m) => m.get(driverId)!),
      this.fees.summary(driverId),
    ]);
    return {
      tier: tierOf(rides, rating.average, rating.cancelRate),
      behaviourScore: rating.average,
      ratings: rating.count,
      cancelRate: rating.cancelRate,
      completedRides: rides,
      capStreak: await this.fees.capStreak(driverId, today.capReached),
      feeToday: today.feeToday,
      dailyCap: today.dailyCap,
    };
  }
}
