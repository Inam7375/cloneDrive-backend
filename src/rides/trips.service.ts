import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, desc, eq, inArray, or } from 'drizzle-orm';
import type { Database } from '../db/database.js';
import {
  driverApplications,
  driverLocations,
  rideRequests,
  TRIP_STATUSES,
  tripRatings,
  tripReports,
  trips,
} from '../db/schema.js';
import { RealtimeGateway } from '../realtime/realtime.gateway.js';
import type { HistoryQuery, TRIP_ACTIONS } from './rides.schemas.js';
import { RATE_WITHIN_MS, RatingsService } from './ratings.service.js';
import { driverCard } from './rides.service.js';

type Status = (typeof TRIP_STATUSES)[number];
type Changes = Partial<typeof trips.$inferInsert>;

/** Who may do what, from which state. Every change is one conditional UPDATE, so double taps and races are safe. */
const RULES: Record<
  (typeof TRIP_ACTIONS)[number],
  {
    by: 'driver' | 'rider' | 'either';
    from: Status[];
    set: (userId: string) => Changes;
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
      })
      .from(trips)
      .innerJoin(rideRequests, eq(rideRequests.id, trips.rideRequestId))
      .innerJoin(
        driverApplications,
        eq(driverApplications.userId, trips.driverId),
      )
      .leftJoin(driverLocations, eq(driverLocations.driverId, trips.driverId))
      .where(
        and(
          or(eq(trips.riderId, userId), eq(trips.driverId, userId)),
          inArray(trips.status, ACTIVE),
        ),
      );
    if (!row) return null;
    const { trip, request, driver, location } = row;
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
   * driver sees no rider identity and no per-trip stars (so a low rating can't be traced back to the rider).
   */
  async history(userId: string, { as, page }: HistoryQuery) {
    const PAGE = 20;
    const rows = await this.db
      .select({
        trip: trips,
        request: rideRequests,
        driver: driverApplications,
        stars: tripRatings.stars,
        reportId: tripReports.id,
      })
      .from(trips)
      .innerJoin(rideRequests, eq(rideRequests.id, trips.rideRequestId))
      .innerJoin(driverApplications, eq(driverApplications.userId, trips.driverId))
      .leftJoin(tripRatings, eq(tripRatings.tripId, trips.id))
      .leftJoin(tripReports, and(eq(tripReports.tripId, trips.id), eq(tripReports.reporterId, userId)))
      .where(
        and(
          eq(as === 'rider' ? trips.riderId : trips.driverId, userId),
          inArray(trips.status, ['completed', 'cancelled']),
        ),
      )
      .orderBy(desc(trips.createdAt), desc(trips.id))
      .limit(PAGE + 1)
      .offset((page - 1) * PAGE);
    const rateAfter = Date.now() - RATE_WITHIN_MS;
    return {
      hasMore: rows.length > PAGE,
      trips: rows.slice(0, PAGE).map(({ trip, request, driver, stars, reportId }) => ({
        id: trip.id,
        role: as,
        status: trip.status,
        cancelledByMe: trip.cancelledBy === userId,
        agreedFare: trip.agreedFare,
        vehicleType: request.vehicleType,
        pickupAddress: request.pickupAddress,
        dropoffAddress: request.dropoffAddress,
        createdAt: trip.createdAt,
        endedAt: trip.endedAt,
        reported: reportId !== null,
        ...(as === 'rider' && {
          driver: driverCard(driver),
          myRating: stars,
          canRate:
            stars === null &&
            trip.status === 'completed' &&
            !!trip.endedAt &&
            trip.endedAt.getTime() > rateAfter,
        }),
      })),
    };
  }

  async act(userId: string, tripId: string, action: keyof typeof RULES) {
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

    const [updated] = await this.db
      .update(trips)
      .set(rule.set(userId))
      .where(and(eq(trips.id, tripId), inArray(trips.status, rule.from)))
      .returning();
    if (!updated)
      throw new ConflictException(
        `Cannot ${action} a trip in its current state`,
      );

    this.realtime.notify([updated.riderId, updated.driverId], 'trip.updated', {
      id: updated.id,
      status: updated.status,
      riderConfirmedEnd: updated.riderConfirmedEnd,
    });
    return updated;
  }
}
