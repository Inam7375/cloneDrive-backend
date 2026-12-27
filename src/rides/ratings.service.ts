import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, avg, count, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { isUniqueViolation, type Database } from '../db/database.js';
import { REPORT_CATEGORIES, riderRatings, tripRatings, tripReports, trips } from '../db/schema.js';
import { RealtimeGateway } from '../realtime/realtime.gateway.js';

export const RATE_WITHIN_MS = 7 * 86_400_000;

export const ratingSchema = z.strictObject({
  stars: z.number().int().min(1).max(5),
  comment: z.string().trim().max(300).optional(),
});
export const reportSchema = z
  .strictObject({
    category: z.enum(REPORT_CATEGORIES),
    details: z.string().trim().max(1000).default(''),
  })
  // "Were you pressured to cancel? Report" is one tap; every other report needs words.
  .refine((r) => r.category === 'pressured_to_cancel' || r.details.length >= 10, {
    path: ['details'],
    message: 'must be at least 10 characters',
  });

/** cancelRate: % of their trips in the last 90 days that they cancelled (a no-show counts for the rider), null if none. */
export type Reputation = { average: number | null; count: number; cancelRate: number | null };
const CANCEL_WINDOW_MS = 90 * 86_400_000;

@Injectable()
export class RatingsService {
  constructor(
    @InjectDrizzle() private readonly db: Database,
    private readonly realtime: RealtimeGateway,
  ) {}

  /** Average stars (1 decimal) and cancel rate per driver. No ratings yet: { average: null, count: 0 } ("New"). */
  of(driverIds: string[]) {
    return this.reputation(driverIds, 'driver');
  }

  /** The same for riders, as drivers see them. */
  ofRiders(riderIds: string[]) {
    return this.reputation(riderIds, 'rider');
  }

  private async reputation(ids: string[], side: 'driver' | 'rider'): Promise<Map<string, Reputation>> {
    const out = new Map(ids.map((id): [string, Reputation] => [id, { average: null, count: 0, cancelRate: null }]));
    if (!ids.length) return out;
    const ratings = side === 'driver' ? tripRatings : riderRatings;
    const rated = side === 'driver' ? tripRatings.driverId : riderRatings.riderId;
    const party = side === 'driver' ? trips.driverId : trips.riderId;
    const [stars, cancels] = await Promise.all([
      this.db.select({ id: rated, average: avg(ratings.stars), count: count() }).from(ratings).where(inArray(rated, ids)).groupBy(rated),
      this.db
        .select({
          id: party,
          total: count(),
          cancelled: sql<number>`count(*) filter (where ${trips.status} = 'cancelled' and ${trips.cancelledBy} = ${party})`.mapWith(Number),
        })
        .from(trips)
        .where(
          and(
            inArray(party, ids),
            inArray(trips.status, ['completed', 'cancelled']),
            gt(trips.createdAt, new Date(Date.now() - CANCEL_WINDOW_MS)),
          ),
        )
        .groupBy(party),
    ]);
    for (const r of stars) Object.assign(out.get(r.id)!, { average: Math.round(Number(r.average) * 10) / 10, count: r.count });
    for (const r of cancels) out.get(r.id)!.cancelRate = Math.round((100 * r.cancelled) / r.total);
    return out;
  }

  /** The rider rates the driver, or the driver the rider: only after it was completed, within 7 days, once each. */
  async rate(userId: string, tripId: string, { stars, comment }: z.infer<typeof ratingSchema>) {
    const [trip] = await this.db
      .select({ riderId: trips.riderId, driverId: trips.driverId })
      .from(trips)
      .where(
        and(
          eq(trips.id, tripId),
          or(eq(trips.riderId, userId), eq(trips.driverId, userId)),
          eq(trips.status, 'completed'),
          gt(trips.endedAt, new Date(Date.now() - RATE_WITHIN_MS)),
        ),
      );
    if (!trip) throw new NotFoundException('No completed trip of yours to rate (rating closes 7 days after the trip)');
    const row = { tripId, riderId: trip.riderId, driverId: trip.driverId, stars, comment: comment || null };
    try {
      await this.db.insert(trip.riderId === userId ? tripRatings : riderRatings).values(row);
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictException('You already rated this trip');
      throw error;
    }
    return { stars };
  }

  /** The rider closes the "Rate your ride" pop-up. Rating from trip history stays possible until the 7 days end. */
  async skip(userId: string, tripId: string) {
    const done = await this.db
      .update(trips)
      .set({ riderRatingSkippedAt: new Date() })
      .where(
        and(
          eq(trips.id, tripId),
          eq(trips.riderId, userId),
          eq(trips.status, 'completed'),
          isNull(trips.riderRatingSkippedAt),
        ),
      )
      .returning({ id: trips.id });
    if (!done.length) {
      const [trip] = await this.db.select({ id: trips.id }).from(trips).where(and(eq(trips.id, tripId), eq(trips.riderId, userId), eq(trips.status, 'completed')));
      if (!trip) throw new NotFoundException('No completed trip of yours');
    }
  }

  /** The trip's rider or driver, once per trip each. Staff get it live. */
  async report(userId: string, tripId: string, input: z.infer<typeof reportSchema>) {
    const [trip] = await this.db
      .select({ status: trips.status })
      .from(trips)
      .where(and(eq(trips.id, tripId), or(eq(trips.riderId, userId), eq(trips.driverId, userId))));
    if (!trip) throw new NotFoundException();
    if (input.category === 'pressured_to_cancel' && trip.status !== 'cancelled')
      throw new ConflictException('Only a cancelled trip can be reported as a pressured cancellation');
    let report: { id: string; createdAt: Date };
    try {
      [report] = await this.db
        .insert(tripReports)
        .values({ tripId, reporterId: userId, ...input })
        .returning({ id: tripReports.id, createdAt: tripReports.createdAt });
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictException('You already reported this trip. Our team will contact you.');
      throw error;
    }
    this.realtime.notifyStaff('report.created', { id: report.id, tripId, category: input.category });
    return { id: report.id, status: 'open' as const };
  }
}
