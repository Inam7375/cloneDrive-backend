import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, desc, eq, gt, inArray, isNull, lte, or, type SQL } from 'drizzle-orm';
import type { Database } from '../db/database.js';
import {
  driverApplications,
  driverLocations,
  rideRequests,
  riderRatings,
  TRIP_STATUSES,
  tripRatings,
  tripReports,
  trips,
  users,
} from '../db/schema.js';
import { RealtimeGateway } from '../realtime/realtime.gateway.js';
import type { CancelTrip, HistoryQuery, TRIP_ACTIONS } from './rides.schemas.js';
import { RATE_WITHIN_MS, RatingsService } from './ratings.service.js';
import { driverCard } from './rides.service.js';

type Status = (typeof TRIP_STATUSES)[number];
type Changes = Partial<typeof trips.$inferInsert>;
type Party = { riderId: string; driverId: string };

/** How long the driver waits at pickup before they may report a no-show. */
export const NO_SHOW_WAIT_MS = 5 * 60_000;
const RIDER_CANCEL_REASONS = new Set(['plans_changed', 'wrong_pickup', 'long_wait', 'other']);
const DRIVER_CANCEL_REASONS = new Set(['vehicle_problem', 'cant_do_ride', 'other']);

/** Who may do what, from which state. Every change is one conditional UPDATE, so double taps and races are safe. */
const RULES: Record<
  (typeof TRIP_ACTIONS)[number],
  {
    by: 'driver' | 'rider' | 'either';
    from: Status[];
    when?: () => SQL;
    tooSoon?: string; // the 409 message when `when` isn't met yet
    set: (userId: string, trip: Party) => Changes;
  }
> = {
  arrive: {
    by: 'driver',
    from: ['driver_assigned'],
    set: () => ({ status: 'driver_arrived', arrivedAt: new Date() }),
  },
  start: {
    by: 'driver',
    from: ['driver_arrived'],
    set: () => ({ status: 'in_progress', startedAt: new Date() }),
  },
  complete: {
    by: 'driver',
    from: ['in_progress'],
    set: () => ({ status: 'completed', endedAt: new Date() }),
  },
  // Once the ride has started it can only be completed; safety problems go through the SOS flow.
  cancel: {
    by: 'either',
    from: ['driver_assigned', 'driver_arrived'],
    set: (userId) => ({
      status: 'cancelled',
      endedAt: new Date(),
      cancelledBy: userId,
    }),
  },
  // The rider didn't come out. Counts as the rider's cancellation, so it doesn't hurt the driver's cancel rate.
  no_show: {
    by: 'driver',
    from: ['driver_arrived'],
    when: () => lte(trips.arrivedAt, new Date(Date.now() - NO_SHOW_WAIT_MS)),
    tooSoon: 'Wait 5 minutes at pickup before reporting a no-show',
    set: (_userId, trip) => ({
      status: 'cancelled',
      endedAt: new Date(),
      cancelledBy: trip.riderId,
      cancelReason: 'no_show',
    }),
  },
  confirm: {
    by: 'rider',
    from: ['completed'],
    set: () => ({ riderConfirmedEnd: true }),
  },
};

const ACTIVE: Status[] = ['driver_assigned', 'driver_arrived', 'in_progress'];

@Injectable()
export class TripsService {
  constructor(
    @InjectDrizzle() private readonly db: Database,
    private readonly realtime: RealtimeGateway,
    private readonly ratings: RatingsService,
  ) {}

  /** The caller's active trip, as a rider or a driver, or null. */
  async current(userId: string) {
    const [row] = await this.db
      .select({
        trip: trips,
        request: rideRequests,
        driver: driverApplications,
        location: driverLocations,
        riderName: users.name,
      })
      .from(trips)
      .innerJoin(rideRequests, eq(rideRequests.id, trips.rideRequestId))
      .innerJoin(
        driverApplications,
        eq(driverApplications.userId, trips.driverId),
      )
      .leftJoin(driverLocations, eq(driverLocations.driverId, trips.driverId))
      .innerJoin(users, eq(users.id, trips.riderId))
      .where(
        and(
          or(eq(trips.riderId, userId), eq(trips.driverId, userId)),
          inArray(trips.status, ACTIVE),
        ),
      );
    if (!row) return null;
    const { trip, request, driver, location, riderName } = row;
    const isRider = trip.riderId === userId;
    return {
      ...trip,
      role: isRider ? 'rider' : 'driver',
      pickup: {
        lat: request.pickupLat,
        lng: request.pickupLng,
        address: request.pickupAddress,
      },
      dropoff: {
        lat: request.dropoffLat,
        lng: request.dropoffLng,
        address: request.dropoffAddress,
      },
      driver: driverCard(driver, (await this.ratings.of([trip.driverId])).get(trip.driverId)),
      // The driver sees the rider's stars and cancel rate, not who rated.
      rider: isRider
        ? undefined
        : { firstName: riderName?.split(' ')[0] ?? null, rating: (await this.ratings.ofRiders([trip.riderId])).get(trip.riderId) },
      driverLocation:
        isRider && location
          ? {
              lat: location.lat,
              lng: location.lng,
              updatedAt: location.updatedAt,
            }
          : undefined,
    };
  }

  /**
   * Past trips (completed or cancelled), newest first, 20 a page. A rider sees the driver and their own rating; a
   * driver sees the passenger's first name and overall stars, never per-trip stars (so a low rating can't be traced
   * back to the rider).
   */
  async history(userId: string, { as, page }: HistoryQuery) {
    const PAGE = 20;
    const rows = await this.tripRows(userId)
      .where(
        and(
          eq(as === 'rider' ? trips.riderId : trips.driverId, userId),
          inArray(trips.status, ['completed', 'cancelled']),
        ),
      )
      .orderBy(desc(trips.createdAt), desc(trips.id))
      .limit(PAGE + 1)
      .offset((page - 1) * PAGE);
    return { hasMore: rows.length > PAGE, trips: await this.tripViews(userId, rows.slice(0, PAGE)) };
  }

  /**
   * "Rate your ride" pop-ups still waiting: the rider's completed trips of the last 7 days, not rated and not skipped,
   * newest first. The app asks on every open / sign-in, so it shows even if the app was closed when the trip ended.
   */
  async pendingRatings(userId: string) {
    const rows = await this.tripRows(userId)
      .where(
        and(
          eq(trips.riderId, userId),
          eq(trips.status, 'completed'),
          gt(trips.endedAt, new Date(Date.now() - RATE_WITHIN_MS)),
          isNull(tripRatings.tripId),
          isNull(trips.riderRatingSkippedAt),
        ),
      )
      .orderBy(desc(trips.endedAt))
      .limit(5);
    return { trips: await this.tripViews(userId, rows) };
  }

  /** One trip the caller rode or drove, any status, with the same privacy as history (Trip details screen). */
  async one(userId: string, tripId: string) {
    const rows = await this.tripRows(userId).where(and(eq(trips.id, tripId), or(eq(trips.riderId, userId), eq(trips.driverId, userId))));
    if (!rows.length) throw new NotFoundException();
    return (await this.tripViews(userId, rows))[0];
  }

  private tripRows(userId: string) {
    return this.db
      .select({
        trip: trips,
        request: rideRequests,
        driver: driverApplications,
        stars: tripRatings.stars,
        riderStars: riderRatings.stars,
        reportId: tripReports.id,
        riderName: users.name,
      })
      .from(trips)
      .innerJoin(rideRequests, eq(rideRequests.id, trips.rideRequestId))
      .innerJoin(driverApplications, eq(driverApplications.userId, trips.driverId))
      .leftJoin(tripRatings, eq(tripRatings.tripId, trips.id))
      .leftJoin(riderRatings, eq(riderRatings.tripId, trips.id))
      .leftJoin(tripReports, and(eq(tripReports.tripId, trips.id), eq(tripReports.reporterId, userId)))
      .innerJoin(users, eq(users.id, trips.riderId))
      .$dynamic();
  }

  private async tripViews(userId: string, rows: Awaited<ReturnType<TripsService['tripRows']>>) {
    const rateAfter = Date.now() - RATE_WITHIN_MS;
    const driven = rows.filter((r) => r.trip.driverId === userId);
    const riderReps = await this.ratings.ofRiders([...new Set(driven.map((r) => r.trip.riderId))]);
    return rows.map(({ trip, request, driver, stars, riderStars, reportId, riderName }) => {
        const as = trip.riderId === userId ? 'rider' : 'driver';
        // The rating this user gave on the trip (never the one they got).
        const myRating = as === 'rider' ? stars : riderStars;
        return {
        id: trip.id,
        role: as,
        status: trip.status,
        cancelledByMe: trip.cancelledBy === userId,
        cancelReason: trip.cancelReason,
        agreedFare: trip.agreedFare,
        vehicleType: request.vehicleType,
        pickupAddress: request.pickupAddress,
        dropoffAddress: request.dropoffAddress,
        pickup: { lat: request.pickupLat, lng: request.pickupLng, address: request.pickupAddress },
        dropoff: { lat: request.dropoffLat, lng: request.dropoffLng, address: request.dropoffAddress },
        createdAt: trip.createdAt,
        arrivedAt: trip.arrivedAt,
        startedAt: trip.startedAt,
        endedAt: trip.endedAt,
        reported: reportId !== null,
        myRating,
        canRate: myRating === null && trip.status === 'completed' && !!trip.endedAt && trip.endedAt.getTime() > rateAfter,
        ...(as === 'rider'
          ? { driver: driverCard(driver) }
          : { passenger: { firstName: riderName?.split(' ')[0] ?? null, rating: riderReps.get(trip.riderId) } }),
      };
      });
  }

  async act(userId: string, tripId: string, action: keyof typeof RULES, cancel: CancelTrip = {}) {
    const [trip] = await this.db
      .select({ riderId: trips.riderId, driverId: trips.driverId })
      .from(trips)
      .where(
        and(
          eq(trips.id, tripId),
          or(eq(trips.riderId, userId), eq(trips.driverId, userId)),
        ),
      );
    if (!trip) throw new NotFoundException();

    const rule = RULES[action];
    const role = trip.driverId === userId ? 'driver' : 'rider';
    if (rule.by !== 'either' && rule.by !== role)
      throw new ForbiddenException(`Only the ${rule.by} can ${action}`);
    const changes = rule.set(userId, trip);
    if (action === 'cancel' && cancel.reason) {
      if (!(role === 'rider' ? RIDER_CANCEL_REASONS : DRIVER_CANCEL_REASONS).has(cancel.reason))
        throw new BadRequestException(`A ${role} can't cancel for "${cancel.reason}"`);
      Object.assign(changes, { cancelReason: cancel.reason, cancelNote: cancel.note || null });
    }

    const [updated] = await this.db
      .update(trips)
      .set(changes)
      .where(and(eq(trips.id, tripId), inArray(trips.status, rule.from), rule.when?.()))
      .returning();
    if (!updated) {
      const [now] = rule.when
        ? await this.db.select({ id: trips.id }).from(trips).where(and(eq(trips.id, tripId), inArray(trips.status, rule.from)))
        : [];
      throw new ConflictException(now ? rule.tooSoon : `Cannot ${action} a trip in its current state`);
    }

    this.realtime.notify([updated.riderId, updated.driverId], 'trip.updated', {
      id: updated.id,
      status: updated.status,
      riderConfirmedEnd: updated.riderConfirmedEnd,
      // Lets the other side's app ask "Were you pressured to cancel?" (POST /trips/:id/report, pressured_to_cancel).
      cancelledBy: updated.cancelledBy && (updated.cancelledBy === updated.riderId ? 'rider' : 'driver'),
      cancelReason: updated.cancelReason,
    });
    // Live pop-up if the rider's app is open, a push if not; GET /trips/pending-ratings covers an offline phone.
    if (action === 'complete') this.realtime.notify([updated.riderId], 'trip.rate', { tripId: updated.id });
    return updated;
  }
}
