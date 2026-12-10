import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, avg, count, eq, gt, inArray, or } from 'drizzle-orm';
import { z } from 'zod';
import { isUniqueViolation, type Database } from '../db/database.js';
import { REPORT_CATEGORIES, tripRatings, tripReports, trips } from '../db/schema.js';
import { RealtimeGateway } from '../realtime/realtime.gateway.js';

export const RATE_WITHIN_MS = 7 * 86_400_000;

export const ratingSchema = z.strictObject({
  stars: z.number().int().min(1).max(5),
  comment: z.string().trim().max(300).optional(),
});
export const reportSchema = z.strictObject({
  category: z.enum(REPORT_CATEGORIES),
  details: z.string().trim().min(10).max(1000),
});

export type DriverRating = { average: number | null; count: number };

@Injectable()
export class RatingsService {
  constructor(
    @InjectDrizzle() private readonly db: Database,
    private readonly realtime: RealtimeGateway,
  ) {}

  /** Average stars per driver, 1 decimal. A driver with no ratings yet: { average: null, count: 0 } ("New"). */
  async of(driverIds: string[]): Promise<Map<string, DriverRating>> {
    const out = new Map(driverIds.map((id): [string, DriverRating] => [id, { average: null, count: 0 }]));
    if (!driverIds.length) return out;
    const rows = await this.db
      .select({ driverId: tripRatings.driverId, average: avg(tripRatings.stars), count: count() })
      .from(tripRatings)
      .where(inArray(tripRatings.driverId, driverIds))
      .groupBy(tripRatings.driverId);
    for (const r of rows) out.set(r.driverId, { average: Math.round(Number(r.average) * 10) / 10, count: r.count });
    return out;
  }

  /** Only the trip's rider, only after it was completed, within 7 days, once. */
  async rate(riderId: string, tripId: string, { stars, comment }: z.infer<typeof ratingSchema>) {
    const [trip] = await this.db
      .select({ driverId: trips.driverId })
      .from(trips)
      .where(
        and(
          eq(trips.id, tripId),
          eq(trips.riderId, riderId),
          eq(trips.status, 'completed'),
          gt(trips.endedAt, new Date(Date.now() - RATE_WITHIN_MS)),
        ),
      );
    if (!trip) throw new NotFoundException('No completed trip of yours to rate (rating closes 7 days after the trip)');
    try {
      await this.db.insert(tripRatings).values({ tripId, riderId, driverId: trip.driverId, stars, comment: comment || null });
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictException('You already rated this trip');
      throw error;
    }
    return { stars };
  }

  /** The trip's rider or driver, once per trip each. Staff get it live. */
  async report(userId: string, tripId: string, input: z.infer<typeof reportSchema>) {
    const [trip] = await this.db
      .select({ id: trips.id })
      .from(trips)
      .where(and(eq(trips.id, tripId), or(eq(trips.riderId, userId), eq(trips.driverId, userId))));
    if (!trip) throw new NotFoundException();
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
