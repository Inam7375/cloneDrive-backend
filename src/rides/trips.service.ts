import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, eq, inArray, or } from 'drizzle-orm';
import type { Database } from '../db/database.js';
import {
  driverApplications,
  driverLocations,
  rideRequests,
  TRIP_STATUSES,
  trips,
} from '../db/schema.js';
import { RealtimeGateway } from '../realtime/realtime.gateway.js';
import type { TRIP_ACTIONS } from './rides.schemas.js';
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
      driver: driverCard(driver),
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
