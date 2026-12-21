import {
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  Injectable,
  Ip,
  Module,
  NotFoundException,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { InjectDrizzle } from '@nestjs/drizzle';
import { alias } from 'drizzle-orm/pg-core';
import { and, asc, desc, eq, gte, isNotNull, lt, or, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { pkMobile } from '../auth/auth.controllers.js';
import { Staff } from '../auth/auth.js';
import { FieldCipher } from '../common/field-cipher.js';
import type { Database } from '../db/database.js';
import {
  auditLog,
  driverApplications,
  driverLocations,
  rideRequests,
  sosIncidents,
  TRIP_STATUSES,
  tripMessages,
  riderRatings,
  tripRatings,
  tripReports,
  trips,
  users,
} from '../db/schema.js';
import { RealtimeGateway, RealtimeModule } from '../realtime/realtime.gateway.js';

const PAGE = 50;
const page = z.coerce.number().int().min(1).max(1000).default(1);
const day = z.iso.date(); // YYYY-MM-DD, Pakistan time
const reason = z.strictObject({ reason: z.string().trim().min(5).max(500) });

export const tripListSchema = z.strictObject({
  status: z.enum(TRIP_STATUSES).optional(),
  phone: pkMobile.optional(), // rider's or driver's
  from: day.optional(),
  to: day.optional(),
  page,
});
export const reportListSchema = z.strictObject({ status: z.enum(['open', 'closed']).default('open'), page });

type StaffActor = { id: string; ip: string | undefined };
const pkDayStart = (d: string) => new Date(`${d}T00:00:00+05:00`);

/** Ops (spec 2.6): trips, rider reports, suspending drivers. Every view of personal data and every action is audit-logged. */
@Injectable()
export class OpsService {
  constructor(
    @InjectDrizzle() private readonly db: Database,
    private readonly cipher: FieldCipher,
    private readonly realtime: RealtimeGateway,
  ) {}

  /** Newest first. No phones or names in the list: those are in the (logged) trip view. */
  async trips(q: z.infer<typeof tripListSchema>) {
    const filters: (SQL | undefined)[] = [
      q.status ? eq(trips.status, q.status) : undefined,
      q.from ? gte(trips.createdAt, pkDayStart(q.from)) : undefined,
      q.to ? lt(trips.createdAt, new Date(pkDayStart(q.to).getTime() + 86_400_000)) : undefined,
    ];
    if (q.phone) {
      const [u] = await this.db.select({ id: users.id }).from(users).where(eq(users.phone, q.phone));
      if (!u) return [];
      filters.push(or(eq(trips.riderId, u.id), eq(trips.driverId, u.id)));
    }
    return this.db
      .select({
        id: trips.id,
        status: trips.status,
        fare: trips.agreedFare,
        vehicleType: rideRequests.vehicleType,
        pickupAddress: rideRequests.pickupAddress,
        dropoffAddress: rideRequests.dropoffAddress,
        createdAt: trips.createdAt,
        endedAt: trips.endedAt,
      })
      .from(trips)
      .innerJoin(rideRequests, eq(rideRequests.id, trips.rideRequestId))
      .where(and(...filters))
      .orderBy(desc(trips.createdAt), desc(trips.id))
      .limit(PAGE)
      .offset((q.page - 1) * PAGE);
  }

  /** Everything about one trip, the chat included (reports of harassment need it). */
  async trip(staff: StaffActor, tripId: string) {
    const rider = alias(users, 'rider');
    const driver = alias(users, 'driver');
    const [row] = await this.db
      .select({ trip: trips, request: rideRequests, rider, driver, application: driverApplications, rating: tripRatings, riderRating: riderRatings })
      .from(trips)
      .innerJoin(rideRequests, eq(rideRequests.id, trips.rideRequestId))
      .innerJoin(rider, eq(rider.id, trips.riderId))
      .innerJoin(driver, eq(driver.id, trips.driverId))
      .innerJoin(driverApplications, eq(driverApplications.userId, trips.driverId))
      .leftJoin(tripRatings, eq(tripRatings.tripId, trips.id))
      .leftJoin(riderRatings, eq(riderRatings.tripId, trips.id))
      .where(eq(trips.id, tripId));
    if (!row) throw new NotFoundException();
    const [reports, messages, incidents] = await Promise.all([
      this.db.select().from(tripReports).where(eq(tripReports.tripId, tripId)).orderBy(asc(tripReports.createdAt)),
      this.db.select().from(tripMessages).where(eq(tripMessages.tripId, tripId)).orderBy(asc(tripMessages.id)),
      this.db
        .select({ id: sosIncidents.id, status: sosIncidents.status, outcome: sosIncidents.outcome, openedAt: sosIncidents.openedAt })
        .from(sosIncidents)
        .where(eq(sosIncidents.tripId, tripId)),
    ]);
    await this.audit(staff, 'trip.viewed', `trip:${tripId}`);
    const { trip, request, application: a } = row;
    const side = (id: string) => (id === trip.riderId ? 'rider' : 'driver');
    return {
      ...trip,
      vehicleType: request.vehicleType,
      womenOnly: request.womenOnly,
      offeredFare: request.offeredFare,
      pickup: { lat: request.pickupLat, lng: request.pickupLng, address: request.pickupAddress },
      dropoff: { lat: request.dropoffLat, lng: request.dropoffLng, address: request.dropoffAddress },
      rider: { id: row.rider.id, phone: row.rider.phone, name: row.rider.name },
      driver: {
        id: row.driver.id,
        phone: row.driver.phone,
        fullName: a.fullName,
        vehicle: `${a.vehicleColor} ${a.vehicleMake} ${a.vehicleModel} (${a.vehicleYear})`,
        plate: a.vehiclePlate,
        suspendedAt: a.suspendedAt,
        suspendedReason: a.suspendedReason,
      },
      cancelledBy: trip.cancelledBy ? side(trip.cancelledBy) : null,
      rating: row.rating ? { stars: row.rating.stars, comment: row.rating.comment } : null, // the rider's, of the driver
      riderRating: row.riderRating ? { stars: row.riderRating.stars, comment: row.riderRating.comment } : null, // the driver's, of the rider
      reports: reports.map((r) => ({ id: r.id, by: side(r.reporterId), category: r.category, details: r.details, status: r.status, resolution: r.resolution, createdAt: r.createdAt })),
      messages: messages.map((m) => ({ from: side(m.senderId), text: this.cipher.decrypt(m.sealed), at: m.createdAt })),
      sos: incidents,
    };
  }

  /** Oldest open first: the queue to work through. */
  reports(q: z.infer<typeof reportListSchema>) {
    return this.db
      .select({
        id: tripReports.id,
        tripId: tripReports.tripId,
        by: tripReports.reporterId,
        riderId: trips.riderId,
        category: tripReports.category,
        details: tripReports.details,
        status: tripReports.status,
        resolution: tripReports.resolution,
        createdAt: tripReports.createdAt,
        closedAt: tripReports.closedAt,
      })
      .from(tripReports)
      .innerJoin(trips, eq(trips.id, tripReports.tripId))
      .where(eq(tripReports.status, q.status))
      .orderBy(q.status === 'open' ? asc(tripReports.createdAt) : desc(tripReports.closedAt))
      .limit(PAGE)
      .offset((q.page - 1) * PAGE)
      .then((rows) => rows.map(({ by, riderId, ...r }) => ({ ...r, by: by === riderId ? 'rider' : 'driver' })));
  }

  async closeReport(staff: StaffActor, reportId: string, resolution: string) {
    return this.db.transaction(async (tx) => {
      const [closed] = await tx
        .update(tripReports)
        .set({ status: 'closed', resolution, closedBy: staff.id, closedAt: new Date() })
        .where(and(eq(tripReports.id, reportId), eq(tripReports.status, 'open')))
        .returning({ id: tripReports.id, status: tripReports.status, closedAt: tripReports.closedAt });
      if (!closed) throw new ConflictException('Only an open report can be closed');
      await tx.insert(auditLog).values({ actorId: staff.id, action: 'report.closed', target: `report:${reportId}`, details: resolution, ip: staff.ip });
      return closed;
    });
  }

  /** Off the road at once: offline now, and no going online until unsuspended. */
  async suspend(staff: StaffActor, driverId: string, why: string) {
    if (staff.id === driverId) throw new ForbiddenException('Staff cannot act on their own driver account');
    await this.db.transaction(async (tx) => {
      const [done] = await tx
        .update(driverApplications)
        .set({ suspendedAt: new Date(), suspendedReason: `staff: ${why}` })
        .where(and(eq(driverApplications.userId, driverId), eq(driverApplications.status, 'approved')))
        .returning({ id: driverApplications.userId });
      if (!done) throw new NotFoundException('No approved driver with this id');
      await tx.update(driverLocations).set({ online: false }).where(eq(driverLocations.driverId, driverId));
      await tx.insert(auditLog).values({ actorId: staff.id, action: 'driver.suspended', target: `driver:${driverId}`, details: why, ip: staff.ip });
    });
    this.realtime.notify([driverId], 'driver.suspended', { reason: why });
    return { suspended: true };
  }

  /** Lifts any suspension (staff, or the SOS video rule after review). */
  async unsuspend(staff: StaffActor, driverId: string, why: string) {
    if (staff.id === driverId) throw new ForbiddenException('Staff cannot act on their own driver account');
    await this.db.transaction(async (tx) => {
      const [done] = await tx
        .update(driverApplications)
        .set({ suspendedAt: null, suspendedReason: null })
        .where(and(eq(driverApplications.userId, driverId), isNotNull(driverApplications.suspendedAt)))
        .returning({ id: driverApplications.userId });
      if (!done) throw new ConflictException('This driver is not suspended');
      await tx.insert(auditLog).values({ actorId: staff.id, action: 'driver.unsuspended', target: `driver:${driverId}`, details: why, ip: staff.ip });
    });
    return { suspended: false };
  }

  private audit(staff: StaffActor, action: string, target: string) {
    return this.db.insert(auditLog).values({ actorId: staff.id, action, target, ip: staff.ip });
  }
}

const id = { schema: z.uuid() };

@Controller('admin')
@Staff('ops')
export class OpsController {
  constructor(private readonly ops: OpsService) {}

  @Get('trips')
  trips(@Query({ schema: tripListSchema }) q: z.infer<typeof tripListSchema>) {
    return this.ops.trips(q);
  }

  @Get('trips/:id')
  trip(@CurrentUser('id') staffId: string, @Ip() ip: string, @Param('id', id) tripId: string) {
    return this.ops.trip({ id: staffId, ip }, tripId);
  }

  @Get('reports')
  reports(@Query({ schema: reportListSchema }) q: z.infer<typeof reportListSchema>) {
    return this.ops.reports(q);
  }

  @Post('reports/:id/close')
  @HttpCode(200)
  closeReport(
    @CurrentUser('id') staffId: string,
    @Ip() ip: string,
    @Param('id', id) reportId: string,
    @Body({ schema: z.strictObject({ resolution: z.string().trim().min(5).max(2000) }) }) body: { resolution: string },
  ) {
    return this.ops.closeReport({ id: staffId, ip }, reportId, body.resolution);
  }

  @Post('drivers/:id/suspend')
  @HttpCode(200)
  suspend(@CurrentUser('id') staffId: string, @Ip() ip: string, @Param('id', id) driverId: string, @Body({ schema: reason }) body: z.infer<typeof reason>) {
    return this.ops.suspend({ id: staffId, ip }, driverId, body.reason);
  }

  @Post('drivers/:id/unsuspend')
  @HttpCode(200)
  unsuspend(@CurrentUser('id') staffId: string, @Ip() ip: string, @Param('id', id) driverId: string, @Body({ schema: reason }) body: z.infer<typeof reason>) {
    return this.ops.unsuspend({ id: staffId, ip }, driverId, body.reason);
  }
}

@Module({ imports: [RealtimeModule], controllers: [OpsController], providers: [OpsService] })
export class OpsModule {}
