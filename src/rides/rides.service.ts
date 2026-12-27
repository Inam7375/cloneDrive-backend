import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import {
  and,
  asc,
  eq,
  getTableColumns,
  gt,
  inArray,
  isNull,
  lte,
  ne,
  notExists,
  desc,
  exists,
  type SQL,
} from 'drizzle-orm';
import { isUniqueViolation, type Database } from '../db/database.js';
import {
  driverApplications,
  driverLocations,
  fakeGpsFlags,
  rideOffers,
  rideRequestIgnores,
  rideRequests,
  trips,
  users,
} from '../db/schema.js';
import { shiftDateOf, shiftWindow } from '../fees/fee-rules.js';
import { FeesService } from '../fees/fees.service.js';
import { IntegrityService } from '../integrity/integrity.js';
import { fareOptions, fareRange } from '../navigation/fare-rules.js';
import { NavigationService } from '../navigation/navigation.service.js';
import { RealtimeGateway } from '../realtime/realtime.gateway.js';
import { arrivalMinutes, distanceKm, kmBetween, within } from './geo.js';
import { RatingsService, type Reputation } from './ratings.service.js';
import type { CreateRide, DriverLocation } from './rides.schemas.js';

const REQUEST_TTL_MS = 10 * 60_000;
const LOCATION_FRESH_MS = 2 * 60_000; // a driver who stopped sending locations is not matched
const ACTIVE_TRIP = [
  'driver_assigned',
  'driver_arrived',
  'in_progress',
] as const;
const FEE_BLOCKED =
  'A fee bill has been unpaid for 7 days. Pay it to go online again.';
// No token: usually a heartbeat after the connection dropped long enough to count as offline, so re-check, don't accuse.
export const SWITCH_TO_DRIVER = 'Switch to driver mode to go online';
export const SWITCH_TO_RIDER = 'Switch to passenger mode to request a ride';
export const DEVICE_RECHECK = 'Go online again so we can re-check this phone.';
export const DEVICE_BLOCKED =
  'This phone failed the security check (rooted, emulator or modified app). Use an unmodified phone with the app from Google Play to drive.';

export const WOMEN_ONLY_FOR_WOMEN =
  'Women-drivers-only rides are for women riders. Set your gender in your profile first.';

export const FAKE_GPS =
  'Fake GPS detected. Turn off any location-faking app to go online. This has been recorded on your account.';

type Request = typeof rideRequests.$inferSelect;
type OnlineDriver = Awaited<ReturnType<RidesService['onlineDriver']>>;

@Injectable()
export class RidesService {
  constructor(
    @InjectDrizzle() private readonly db: Database,
    private readonly realtime: RealtimeGateway,
    private readonly ratings: RatingsService,
    private readonly fees: FeesService,
    private readonly integrity: IntegrityService,
    private readonly navigation: NavigationService,
  ) {}

  // ---------- Driver ----------

  async updateLocation(
    driverId: string,
    { lat, lng, online, mocked, integrityToken }: DriverLocation,
  ) {
    if (online && mocked) await this.flagFakeGps(driverId, lat, lng); // throws
    if (online && !(await this.approvedDriver(driverId)))
      throw new ForbiddenException(
        'Only approved, unsuspended drivers can go online',
      );
    if (online && (await this.fees.isBlocked(driverId)))
      throw new ForbiddenException(FEE_BLOCKED);
    // Attest once per going-online, not on every heartbeat (Google allows ~10k checks a day). Fails closed for drivers.
    if (online && !(await this.isOnline(driverId))) {
      const [me] = await this.db.select({ lastRole: users.lastRole }).from(users).where(eq(users.id, driverId));
      if (me?.lastRole !== 'driver') throw new ConflictException(SWITCH_TO_DRIVER);
      if (!integrityToken) throw new ForbiddenException(DEVICE_RECHECK);
      const check = await this.integrity.check(
        `online:${driverId}`,
        integrityToken,
      );
      if (check === 'failed') throw new ForbiddenException(DEVICE_BLOCKED);
      if (check === 'unavailable')
        throw new ServiceUnavailableException(
          'Could not check this phone right now. Try again in a minute.',
        );
      // Starting a shift locks the vehicle until 04:00 (PUT /driver/active-vehicle refuses until then).
      await this.db
        .update(driverApplications)
        .set({ vehicleLockedUntil: shiftWindow(shiftDateOf(new Date())).end })
        .where(eq(driverApplications.userId, driverId));
    }
    const values = { lat, lng, online, updatedAt: new Date() };
    await this.db
      .insert(driverLocations)
      .values({ driverId, ...values })
      .onConflictDoUpdate({ target: driverLocations.driverId, set: values });
    // The rider of the driver's active trip follows the car live (the same point GET /trips/current returns).
    if (online) {
      const [trip] = await this.db
        .select({ id: trips.id, riderId: trips.riderId })
        .from(trips)
        .where(and(eq(trips.driverId, driverId), inArray(trips.status, ACTIVE_TRIP)));
      if (trip) this.realtime.notify([trip.riderId], 'trip.location', { tripId: trip.id, lat, lng, at: values.updatedAt });
    }
    return { online };
  }

  /** "Ignore": this driver stops seeing the request; it stays open for the others. */
  async ignoreRequest(driverId: string, requestId: string) {
    const driver = await this.onlineDriver(driverId);
    const [request] = await this.db
      .select({ id: rideRequests.id })
      .from(rideRequests)
      .where(and(eq(rideRequests.id, requestId), this.visibleTo(driver)));
    if (!request) throw new NotFoundException('Ride request not found or no longer open');
    await this.db.insert(rideRequestIgnores).values({ rideRequestId: requestId, driverId }).onConflictDoNothing();
  }

  async nearbyRequests(driverId: string) {
    const driver = await this.onlineDriver(driverId);
    const rows = await this.db
      .select({
        ...this.requestColumns(),
        riderId: rideRequests.riderId,
        riderName: users.name,
        distanceKm: distanceKm(
          rideRequests.pickupLat,
          rideRequests.pickupLng,
          driver.lat,
          driver.lng,
        ),
      })
      .from(rideRequests)
      .innerJoin(users, eq(users.id, rideRequests.riderId))
      .where(this.visibleTo(driver))
      .orderBy(
        asc(
          distanceKm(
            rideRequests.pickupLat,
            rideRequests.pickupLng,
            driver.lat,
            driver.lng,
          ),
        ),
      )
      .limit(50);
    const riders = await this.ratings.ofRiders([...new Set(rows.map((r) => r.riderId))]);
    return rows.map(({ riderId, riderName, ...r }) => ({ ...forDriverEyes(r), rider: { firstName: firstName(riderName), rating: riders.get(riderId) } }));
  }

  /** Accept the rider's fare (same amount) or counter with another. One live offer per driver per request. */
  async makeOffer(driverId: string, requestId: string, amount: number) {
    const driver = await this.onlineDriver(driverId);
    const [request] = await this.db
      .select({
        riderId: rideRequests.riderId,
        pickupLat: rideRequests.pickupLat,
        pickupLng: rideRequests.pickupLng,
        suggestedFare: rideRequests.suggestedFare,
        offeredFare: rideRequests.offeredFare,
        autoMatch: rideRequests.autoMatch,
      })
      .from(rideRequests)
      .where(and(eq(rideRequests.id, requestId), this.visibleTo(driver)));
    if (!request)
      throw new NotFoundException('Ride request not found or no longer open');
    assertInRange(amount, request.suggestedFare);

    const [offer] = await this.db
      .insert(rideOffers)
      .values({ rideRequestId: requestId, driverId, amount })
      .onConflictDoUpdate({
        target: [rideOffers.rideRequestId, rideOffers.driverId],
        // A new ask replaces the old one and any counter to it.
        set: { amount, createdAt: new Date(), counterAmount: null, counterStatus: null },
        setWhere: eq(rideOffers.status, 'pending'),
      })
      .returning({
        id: rideOffers.id,
        amount: rideOffers.amount,
        status: rideOffers.status,
      });
    if (!offer) throw new ConflictException('This offer was already decided');

    // Auto-match: the first driver who accepts the rider's own fare gets the ride, no picking.
    if (request.autoMatch && amount === request.offeredFare) {
      const trip = await this.acceptOffer(request.riderId, requestId, offer.id, { by: 'auto' }).catch((error: unknown) => {
        throw error instanceof ConflictException ? new ConflictException('Another driver got this ride') : error;
      });
      return { ...offer, status: 'accepted' as const, tripId: trip.id };
    }

    this.realtime.notify([request.riderId], 'ride.offer', {
      rideRequestId: requestId,
      ...offer,
      arrivalMinutes: arrivalMinutes(
        kmBetween(driver, pickupOf(request)),
        driver.vehicleType,
      ),
      driver: driverCard(driver, (await this.ratings.of([driverId])).get(driverId)),
    });
    return offer;
  }

  // ---------- Rider ----------

  async createRequest(riderId: string, input: CreateRide) {
    const [rider] = await this.db
      .select({ gender: users.gender, showLocation: users.showLocationToDrivers, lastRole: users.lastRole })
      .from(users)
      .where(eq(users.id, riderId));
    if (rider?.lastRole !== 'rider') throw new ConflictException(SWITCH_TO_RIDER);
    if (input.womenOnly && rider?.gender !== 'female') throw new ForbiddenException(WOMEN_ONLY_FOR_WOMEN);
    const now = new Date();
    // Expired requests stop counting as "open" before the one-open-request rule is checked.
    await this.db
      .update(rideRequests)
      .set({ status: 'expired' })
      .where(
        and(
          eq(rideRequests.riderId, riderId),
          eq(rideRequests.status, 'open'),
          lte(rideRequests.expiresAt, now),
        ),
      );
    if (await this.activeTrip('rider', riderId))
      throw new ConflictException('Finish your current trip first');
    // Our own estimate, never the app's: the range can't be widened by a modified client.
    const { suggestedFare } = await this.navigation.estimate(input.pickup, input.dropoff, input.vehicleType);
    assertInRange(input.offeredFare, suggestedFare);

    let request: Request;
    try {
      [request] = await this.db
        .insert(rideRequests)
        .values({
          riderId,
          vehicleType: input.vehicleType,
          womenOnly: input.womenOnly,
          autoMatch: input.autoMatch,
          exactPickup: rider?.showLocation ?? true,
          pickupLat: input.pickup.lat,
          pickupLng: input.pickup.lng,
          pickupAddress: input.pickup.address,
          dropoffLat: input.dropoff.lat,
          dropoffLng: input.dropoff.lng,
          dropoffAddress: input.dropoff.address,
          offeredFare: input.offeredFare,
          suggestedFare,
          expiresAt: new Date(now.getTime() + REQUEST_TTL_MS),
        })
        .returning();
    } catch (error) {
      if (isUniqueViolation(error))
        throw new ConflictException('You already have an open ride request');
      throw error;
    }

    const view = requestView(request);
    const nearby = await this.nearbyDrivers(request);
    this.realtime.notify(
      nearby.map((d) => d.id),
      'ride.requested',
      await this.forDrivers(request),
    );
    return view;
  }

  /** The rider's open request after an app restart or reinstall; 404 when there is none. */
  async currentRequest(riderId: string) {
    const [open] = await this.db
      .select({ id: rideRequests.id })
      .from(rideRequests)
      .where(and(eq(rideRequests.riderId, riderId), eq(rideRequests.status, 'open'), gt(rideRequests.expiresAt, new Date())));
    if (!open) throw new NotFoundException('No open ride request');
    return this.getRequest(riderId, open.id);
  }

  /** The rider's own request with the pending offers. Someone else's request is simply not found. */
  async getRequest(riderId: string, requestId: string) {
    const [request] = await this.db
      .select()
      .from(rideRequests)
      .where(
        and(eq(rideRequests.id, requestId), eq(rideRequests.riderId, riderId)),
      );
    if (!request) throw new NotFoundException();
    const offers = await this.db
      .select({
        id: rideOffers.id,
        amount: rideOffers.amount,
        status: rideOffers.status,
        counterAmount: rideOffers.counterAmount,
        counterStatus: rideOffers.counterStatus,
        createdAt: rideOffers.createdAt,
        driver: driverApplications,
        at: { lat: driverLocations.lat, lng: driverLocations.lng },
      })
      .from(rideOffers)
      .innerJoin(
        driverApplications,
        eq(driverApplications.userId, rideOffers.driverId),
      )
      .leftJoin(
        driverLocations,
        eq(driverLocations.driverId, rideOffers.driverId),
      )
      .where(
        and(
          eq(rideOffers.rideRequestId, requestId),
          eq(rideOffers.status, 'pending'),
        ),
      )
      .orderBy(asc(rideOffers.amount));
    const ratings = await this.ratings.of(offers.map((o) => o.driver.userId));
    return {
      ...requestView(request),
      // The band for "Raise fare" while searching (null for requests made before the 70-150% rule).
      ...(request.suggestedFare === null
        ? { minFare: null, maxFare: null, fareOptions: null }
        : { ...fareRange(request.suggestedFare), fareOptions: fareOptions(request.suggestedFare) }),
      offers: offers.map(({ driver, at, ...o }) => ({
        ...o,
        arrivalMinutes: at
          ? arrivalMinutes(kmBetween(at, pickupOf(request)), driver.vehicleType)
          : null,
        driver: driverCard(driver, ratings.get(driver.userId)),
      })),
    };
  }

  /** The rider picks an offer; also run for auto-match and for a driver accepting the rider's counter (`fare`). */
  async acceptOffer(riderId: string, requestId: string, offerId: string, { fare, by = 'rider' }: { fare?: number; by?: 'rider' | 'driver' | 'auto' } = {}) {
    let result: { trip: typeof trips.$inferSelect; losers: string[] };
    try {
      result = await this.db.transaction(async (tx) => {
        const now = new Date();
        const [request] = await tx
          .update(rideRequests)
          .set({ status: 'accepted' })
          .where(
            and(
              eq(rideRequests.id, requestId),
              eq(rideRequests.riderId, riderId),
              eq(rideRequests.status, 'open'),
              gt(rideRequests.expiresAt, now),
            ),
          )
          .returning({ id: rideRequests.id });
        if (!request)
          throw new ConflictException('This ride request is no longer open');

        const [offer] = await tx
          .update(rideOffers)
          .set({ status: 'accepted' })
          .where(
            and(
              eq(rideOffers.id, offerId),
              eq(rideOffers.rideRequestId, requestId),
              eq(rideOffers.status, 'pending'),
            ),
          )
          .returning();
        if (!offer) throw new NotFoundException('Offer not found');

        const [trip] = await tx
          .insert(trips)
          .values({
            rideRequestId: requestId,
            riderId,
            driverId: offer.driverId,
            agreedFare: fare ?? offer.amount,
          })
          .returning();
        const losers = await tx
          .update(rideOffers)
          .set({ status: 'rejected' })
          .where(
            and(
              eq(rideOffers.rideRequestId, requestId),
              eq(rideOffers.status, 'pending'),
            ),
          )
          .returning({ driverId: rideOffers.driverId });
        return { trip, losers: losers.map((l) => l.driverId) };
      });
    } catch (error) {
      // trips_one_active_per_driver: the driver took another ride a moment ago.
      if (isUniqueViolation(error))
        throw new ConflictException('This driver is no longer available');
      throw error;
    }
    // Whoever didn't tap "accept" hears about it.
    this.realtime.notify(by === 'rider' ? [result.trip.driverId] : by === 'driver' ? [riderId] : [riderId, result.trip.driverId], 'ride.accepted', result.trip);
    this.realtime.notify(result.losers, 'ride.closed', {
      rideRequestId: requestId,
    });
    return result.trip;
  }

  async cancelRequest(riderId: string, requestId: string, { reason, note }: { reason?: Request['cancelReason']; note?: string }) {
    const [request] = await this.db
      .update(rideRequests)
      .set({ status: 'cancelled', cancelReason: reason ?? null, cancelNote: note || null })
      .where(
        and(
          eq(rideRequests.id, requestId),
          eq(rideRequests.riderId, riderId),
          eq(rideRequests.status, 'open'),
        ),
      )
      .returning({ id: rideRequests.id });
    if (!request) throw new ConflictException('No open ride request to cancel');
    const offered = await this.db
      .update(rideOffers)
      .set({ status: 'rejected' })
      .where(
        and(
          eq(rideOffers.rideRequestId, requestId),
          eq(rideOffers.status, 'pending'),
        ),
      )
      .returning({ driverId: rideOffers.driverId });
    this.realtime.notify(
      offered.map((o) => o.driverId),
      'ride.closed',
      { rideRequestId: requestId },
    );
    return { status: 'cancelled' as const };
  }

  /** The rider's one counter to a driver who asked more than the rider's fare: strictly between the two. */
  async counterOffer(riderId: string, requestId: string, offerId: string, amount: number) {
    const [row] = await this.db
      .select({ request: rideRequests, offer: rideOffers })
      .from(rideOffers)
      .innerJoin(rideRequests, eq(rideRequests.id, rideOffers.rideRequestId))
      .where(and(eq(rideOffers.id, offerId), eq(rideRequests.id, requestId), eq(rideRequests.riderId, riderId)));
    if (!row) throw new NotFoundException('Offer not found');
    const { request, offer } = row;
    if (request.status !== 'open' || offer.status !== 'pending') throw new ConflictException('This offer is no longer open');
    if (amount <= request.offeredFare || amount >= offer.amount)
      throw new BadRequestException(`Your counter must be between Rs ${request.offeredFare} and Rs ${offer.amount}`);
    assertInRange(amount, request.suggestedFare);
    const [set] = await this.db
      .update(rideOffers)
      .set({ counterAmount: amount, counterStatus: 'pending' })
      .where(and(eq(rideOffers.id, offerId), eq(rideOffers.status, 'pending'), eq(rideOffers.amount, offer.amount), isNull(rideOffers.counterStatus)))
      .returning({ id: rideOffers.id });
    if (!set) throw new ConflictException('You already countered this driver');
    this.realtime.notify([offer.driverId], 'ride.counter', { rideRequestId: requestId, offerId, amount });
    return { offerId, counterAmount: amount, counterStatus: 'pending' as const };
  }

  /** The driver accepts the rider's counter (the trip starts at that price) or declines it (their ask stands). */
  async answerCounter(driverId: string, requestId: string, accept: boolean) {
    const [offer] = await this.db
      .select({ id: rideOffers.id, counterAmount: rideOffers.counterAmount, riderId: rideRequests.riderId })
      .from(rideOffers)
      .innerJoin(rideRequests, eq(rideRequests.id, rideOffers.rideRequestId))
      .where(
        and(
          eq(rideOffers.rideRequestId, requestId),
          eq(rideOffers.driverId, driverId),
          eq(rideOffers.status, 'pending'),
          eq(rideOffers.counterStatus, 'pending'),
        ),
      );
    if (!offer) throw new NotFoundException('No counter waiting for you on this request');
    if (accept) return this.acceptOffer(offer.riderId, requestId, offer.id, { fare: offer.counterAmount!, by: 'driver' });
    await this.db.update(rideOffers).set({ counterStatus: 'declined' }).where(eq(rideOffers.id, offer.id));
    this.realtime.notify([offer.riderId], 'ride.counter_declined', { rideRequestId: requestId, offerId: offer.id });
    return { offerId: offer.id, counterStatus: 'declined' as const };
  }

  /**
   * The rider changes their fare for everyone (the app's -5/+5 stepper): any whole PKR within 70%-150% of the
   * suggested fare, up or down (owner, 24 Dec 2026). Drivers nearby see it at once; the request gets a fresh 10
   * minutes. Drivers' own pending asks keep their amounts.
   */
  async setFare(riderId: string, requestId: string, offeredFare: number) {
    const now = new Date();
    const [current] = await this.db
      .select({ suggestedFare: rideRequests.suggestedFare })
      .from(rideRequests)
      .where(and(eq(rideRequests.id, requestId), eq(rideRequests.riderId, riderId)));
    if (current) assertInRange(offeredFare, current.suggestedFare);
    const [request] = await this.db
      .update(rideRequests)
      .set({ offeredFare, expiresAt: new Date(now.getTime() + REQUEST_TTL_MS) })
      .where(
        and(
          eq(rideRequests.id, requestId),
          eq(rideRequests.riderId, riderId),
          eq(rideRequests.status, 'open'),
          gt(rideRequests.expiresAt, now),
        ),
      )
      .returning();
    if (!request) throw new ConflictException('This ride request is no longer open');
    const view = requestView(request);
    const nearby = await this.nearbyDrivers(request);
    this.realtime.notify(
      nearby.map((d) => d.id),
      'ride.updated',
      await this.forDrivers(request),
    );
    return view;
  }

  /** Turn one driver's offer down. That driver can't offer on this request again and no longer sees it. */
  async declineOffer(riderId: string, requestId: string, offerId: string) {
    const [offer] = await this.db
      .update(rideOffers)
      .set({ status: 'rejected' })
      .where(
        and(
          eq(rideOffers.id, offerId),
          eq(rideOffers.rideRequestId, requestId),
          eq(rideOffers.status, 'pending'),
          exists(
            this.db
              .select({ id: rideRequests.id })
              .from(rideRequests)
              .where(
                and(
                  eq(rideRequests.id, requestId),
                  eq(rideRequests.riderId, riderId),
                  eq(rideRequests.status, 'open'),
                ),
              ),
          ),
        ),
      )
      .returning({ driverId: rideOffers.driverId });
    if (!offer) throw new NotFoundException('No pending offer with this id');
    this.realtime.notify([offer.driverId], 'ride.closed', {
      rideRequestId: requestId,
    });
    return { status: 'rejected' as const };
  }

  // ---------- Helpers ----------

  /** Online, approved, free drivers of the right kind near the pickup: who a request is shown to. */
  private nearbyDrivers(request: Request) {
    return this.db
      .select({ id: driverLocations.driverId })
      .from(driverLocations)
      .innerJoin(
        driverApplications,
        eq(driverApplications.userId, driverLocations.driverId),
      )
      .where(
        and(
          eq(driverLocations.online, true),
          gt(
            driverLocations.updatedAt,
            new Date(Date.now() - LOCATION_FRESH_MS),
          ),
          eq(driverApplications.status, 'approved'),
          isNull(driverApplications.suspendedAt),
          eq(driverApplications.vehicleType, request.vehicleType),
          request.womenOnly
            ? eq(driverApplications.gender, 'female')
            : undefined,
          ne(driverLocations.driverId, request.riderId),
          within(
            driverLocations.lat,
            driverLocations.lng,
            request.pickupLat,
            request.pickupLng,
          ),
          notExists(
            this.db
              .select({ id: trips.id })
              .from(trips)
              .where(
                and(
                  eq(trips.driverId, driverLocations.driverId),
                  inArray(trips.status, ACTIVE_TRIP),
                ),
              ),
          ),
        ),
      );
  }

  private async approvedDriver(driverId: string) {
    const [driver] = await this.db
      .select()
      .from(driverApplications)
      .where(
        and(
          eq(driverApplications.userId, driverId),
          eq(driverApplications.status, 'approved'),
          isNull(driverApplications.suspendedAt),
        ),
      );
    return driver;
  }

  /** Spec §6: block the driver (offline now, refused) and flag the account (recorded, staff alerted). */
  private async flagFakeGps(driverId: string, lat: number, lng: number): Promise<never> {
    await this.db
      .update(driverLocations)
      .set({ online: false, updatedAt: new Date() })
      .where(eq(driverLocations.driverId, driverId));
    const [last] = await this.db
      .select({ at: fakeGpsFlags.at })
      .from(fakeGpsFlags)
      .where(eq(fakeGpsFlags.driverId, driverId))
      .orderBy(desc(fakeGpsFlags.at))
      .limit(1);
    // One record a minute: a driver retrying every few seconds is one incident, not hundreds of rows.
    if (!last || Date.now() - last.at.getTime() > 60_000) {
      await this.db.insert(fakeGpsFlags).values({ driverId, lat, lng });
      this.realtime.notifyStaff('driver.fake_gps', { driverId, lat, lng, at: new Date() });
    }
    throw new ForbiddenException(FAKE_GPS);
  }

  private async isOnline(driverId: string) {
    const [row] = await this.db
      .select({ id: driverLocations.driverId })
      .from(driverLocations)
      .where(
        and(
          eq(driverLocations.driverId, driverId),
          eq(driverLocations.online, true),
          gt(
            driverLocations.updatedAt,
            new Date(Date.now() - LOCATION_FRESH_MS),
          ),
        ),
      );
    return !!row;
  }

  /** Approved, online, a fresh location, and not busy with a trip. */
  private async onlineDriver(driverId: string) {
    const driver = await this.approvedDriver(driverId);
    if (!driver)
      throw new ForbiddenException('Only approved drivers can take rides');
    if (await this.fees.isBlocked(driverId))
      throw new ForbiddenException(FEE_BLOCKED);
    const [location] = await this.db
      .select()
      .from(driverLocations)
      .where(
        and(
          eq(driverLocations.driverId, driverId),
          eq(driverLocations.online, true),
          gt(
            driverLocations.updatedAt,
            new Date(Date.now() - LOCATION_FRESH_MS),
          ),
        ),
      );
    if (!location)
      throw new ConflictException('Go online and share your location first');
    if (await this.activeTrip('driver', driverId))
      throw new ConflictException('Finish your current trip first');
    return { ...driver, lat: location.lat, lng: location.lng };
  }

  private async activeTrip(role: 'rider' | 'driver', userId: string) {
    const [trip] = await this.db
      .select({ id: trips.id })
      .from(trips)
      .where(
        and(
          eq(role === 'rider' ? trips.riderId : trips.driverId, userId),
          inArray(trips.status, ACTIVE_TRIP),
        ),
      );
    return trip;
  }

  /** What a driver may see: open, unexpired, their vehicle type, within reach, women-only only for women drivers. */
  private visibleTo(driver: OnlineDriver): SQL {
    return and(
      eq(rideRequests.status, 'open'),
      gt(rideRequests.expiresAt, new Date()),
      eq(rideRequests.vehicleType, driver.vehicleType),
      driver.gender === 'female'
        ? undefined
        : eq(rideRequests.womenOnly, false),
      ne(rideRequests.riderId, driver.userId),
      // A driver who tapped "Ignore" doesn't see it again.
      notExists(
        this.db
          .select({ id: rideRequestIgnores.driverId })
          .from(rideRequestIgnores)
          .where(and(eq(rideRequestIgnores.rideRequestId, rideRequests.id), eq(rideRequestIgnores.driverId, driver.userId))),
      ),
      // A rider who declined this driver doesn't want them: hide the request from them.
      notExists(
        this.db
          .select({ id: rideOffers.id })
          .from(rideOffers)
          .where(
            and(
              eq(rideOffers.rideRequestId, rideRequests.id),
              eq(rideOffers.driverId, driver.userId),
              eq(rideOffers.status, 'rejected'),
            ),
          ),
      ),
      within(
        rideRequests.pickupLat,
        rideRequests.pickupLng,
        driver.lat,
        driver.lng,
      ),
    )!;
  }

  /** A request as drivers see it: no rider identity, but the rider's stars and cancel rate. */
  private async forDrivers(request: Request) {
    const [rider] = await this.db.select({ name: users.name }).from(users).where(eq(users.id, request.riderId));
    const rating = (await this.ratings.ofRiders([request.riderId])).get(request.riderId);
    return { ...forDriverEyes(requestView(request)), rider: { firstName: firstName(rider?.name ?? null), rating } };
  }

  private requestColumns() {
    const {
      riderId: _riderId,
      status: _status,
      createdAt: _createdAt,
      ...columns
    } = getTableColumns(rideRequests);
    return columns;
  }
}

/** Drivers see only a rider's first name ("Sara"), never the full name, before and during the trip request. */
const firstName = (name: string | null) => name?.split(' ')[0] ?? null;

/**
 * "Show your location to drivers" off: until the rider accepts a driver, drivers see the pickup only to ~500 m
 * (0.005°), the distance to 0.5 km, and no address. The trip itself has the exact point.
 */
function forDriverEyes<T extends { exactPickup: boolean; pickupLat: number; pickupLng: number; pickupAddress: string | null; distanceKm?: number }>(r: T) {
  if (r.exactPickup) return r;
  const coarse = (x: number) => Number((Math.round(x / 0.005) * 0.005).toFixed(3));
  return {
    ...r,
    pickupLat: coarse(r.pickupLat),
    pickupLng: coarse(r.pickupLng),
    pickupAddress: null,
    ...(r.distanceKm !== undefined && { distanceKm: Math.round(r.distanceKm * 2) / 2 }),
  };
}

/** 400 unless the amount is within 70%-150% of the route's suggested fare. Requests from before the rule have none. */
function assertInRange(amount: number, suggested: number | null) {
  if (suggested === null) return;
  const { minFare, maxFare } = fareRange(suggested);
  if (amount < minFare || amount > maxFare)
    throw new BadRequestException(`The fare must be between Rs ${minFare} and Rs ${maxFare} for this trip`);
}

const pickupOf = (r: { pickupLat: number; pickupLng: number }) => ({
  lat: r.pickupLat,
  lng: r.pickupLng,
});

/** A request as anyone outside the rider sees it: no rider identity. */
function requestView({ riderId: _riderId, ...request }: Request) {
  return request;
}

/** A driver as the rider sees them: first name and the vehicle to look for. No phone, no CNIC. */
export function driverCard(d: typeof driverApplications.$inferSelect, rating?: Reputation) {
  return {
    rating,
    firstName: d.fullName.split(' ')[0],
    gender: d.gender,
    vehicleType: d.vehicleType,
    vehicle: `${d.vehicleColor} ${d.vehicleMake} ${d.vehicleModel} (${d.vehicleYear})`,
    plate: d.vehiclePlate,
  };
}
