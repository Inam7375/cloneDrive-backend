import { ConflictException, ForbiddenException, GoneException, Inject, Injectable, Logger, type MessageEvent, NotFoundException } from '@nestjs/common';
import { AuthenticationStorage, type SessionRecord } from '@nestjs/authentication';
import { filter, interval, map, merge, type Observable, startWith, switchMap, takeUntil, timer } from 'rxjs';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, asc, count, desc, eq, gt, inArray, isNull, lt, ne, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { SmsSender } from '../auth/sms-sender.js';
import { CONFIG, type Config } from '../config.js';
import { isUniqueViolation, type Database } from '../db/database.js';
import {
  auditLog,
  driverApplications,
  driverLocations,
  recordings,
  rideRequests,
  sosIncidents,
  sosLocations,
  SOS_OUTCOMES,
  tripShares,
  trips,
  trustedContacts,
  users,
} from '../db/schema.js';
import { DocumentStorage } from '../drivers/document-storage.js';
import { RealtimeGateway } from '../realtime/realtime.gateway.js';
import { driverCard } from '../rides/rides.service.js';
import { LiveKit } from './livekit.js';
import type { Contact, Point, RecordingUpload } from './sos.schemas.js';

const STREAM_GRACE_MS = 60_000; // spec 2.4.6: driver's video missing for more than 60 s -> suspended pending review
const RECORDING_DAYS = 30;
const MAX_RECORDINGS_PER_USER = 200; // per incident; rider audio comes in 30 s chunks (100 minutes)
const UPLOAD_AFTER_CLOSE_MS = 10 * 60_000;
const LIVE = ['open', 'accepted'] as const;
const ACTIVE_TRIP = ['driver_assigned', 'driver_arrived', 'in_progress'] as const;
const DAY_MS = 86_400_000;

type Outcome = (typeof SOS_OUTCOMES)[number];
type Staff = { id: string; ip: string | undefined };
type Incident = typeof sosIncidents.$inferSelect;

const room = (incidentId: string) => `sos-${incidentId}`;
const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');
const STAFF_IDLE_MS = 30 * 60_000; // session.idleTtl in app.module.ts
const suspensionReason = (incidentId: string, why: 'stream_lost' | Outcome) => `sos:${incidentId}:${why}`;

@Injectable()
export class SosService {
  private readonly logger = new Logger(SosService.name);

  constructor(
    @InjectDrizzle() private readonly db: Database,
    @Inject(CONFIG) private readonly config: Config,
    private readonly realtime: RealtimeGateway,
    private readonly sms: SmsSender,
    private readonly storage: DocumentStorage,
    private readonly liveKit: LiveKit,
    private readonly authStorage: AuthenticationStorage,
  ) {}

  // ---------- Trusted contacts ----------

  contacts(userId: string) {
    return this.db
      .select({ name: trustedContacts.name, phone: trustedContacts.phone })
      .from(trustedContacts)
      .where(eq(trustedContacts.userId, userId))
      .orderBy(asc(trustedContacts.createdAt));
  }

  /** Replaces the whole list (max 3, enforced by the schema). */
  async setContacts(userId: string, list: Contact[]) {
    const [me] = await this.db.select({ phone: users.phone }).from(users).where(eq(users.id, userId));
    if (list.some((c) => c.phone === me.phone)) throw new ConflictException('You cannot be your own trusted contact');
    await this.db.transaction(async (tx) => {
      await tx.delete(trustedContacts).where(eq(trustedContacts.userId, userId));
      if (list.length) await tx.insert(trustedContacts).values(list.map((c) => ({ userId, ...c })));
    });
    return this.contacts(userId);
  }

  // ---------- Rider / driver ----------

  /** The emergency button. Pressing it again on the same trip returns the incident already running. */
  async trigger(userId: string, tripId: string, at: Point) {
    const [trip] = await this.db
      .select({ id: trips.id, riderId: trips.riderId, driverId: trips.driverId })
      .from(trips)
      .where(and(eq(trips.id, tripId), or(eq(trips.riderId, userId), eq(trips.driverId, userId)), inArray(trips.status, ACTIVE_TRIP)));
    if (!trip) throw new NotFoundException('No active trip of yours with this id');

    const token = randomBytes(32).toString('base64url');
    let incident: Incident;
    try {
      [incident] = await this.db
        .insert(sosIncidents)
        .values({ tripId, riderId: trip.riderId, driverId: trip.driverId, triggeredBy: userId, trackTokenHash: sha256(token) })
        .returning();
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      const [live] = await this.db.select().from(sosIncidents).where(and(eq(sosIncidents.tripId, tripId), inArray(sosIncidents.status, LIVE)));
      if (!live) throw error;
      await this.addLocation(userId, live.id, at);
      return participantView(live, userId);
    }

    await this.db.insert(sosLocations).values({ incidentId: incident.id, userId, ...at });
    await this.db.insert(auditLog).values({ actorId: userId, action: 'sos.triggered', target: `sos:${incident.id}` });

    this.realtime.notifyStaff('sos.opened', { id: incident.id, tripId, triggeredBy: userId === trip.riderId ? 'rider' : 'driver', ...at });
    // The driver's app starts camera + mic on this event, without a tap (spec 2.4.2); the rider's app starts audio.
    this.realtime.notify([trip.riderId, trip.driverId], 'sos.started', { incidentId: incident.id });
    await this.alertContacts(trip, userId, token);
    return participantView(incident, userId);
  }

  async addLocation(userId: string, incidentId: string, at: Point) {
    await this.liveIncidentOf(userId, incidentId);
    await this.db.insert(sosLocations).values({ incidentId, userId, ...at });
    this.realtime.notifyStaff('sos.location', { incidentId, userId, ...at, at: new Date() });
    return { ok: true };
  }

  /**
   * "I'm safe" from the person who pressed SOS. Only a flag for the Safety Desk: the incident stays open until staff
   * close it, because someone can be forced to tap it.
   */
  async markSafe(userId: string, incidentId: string) {
    const [incident] = await this.db
      .update(sosIncidents)
      .set({ safeAt: sql`coalesce(${sosIncidents.safeAt}, now())` })
      .where(and(eq(sosIncidents.id, incidentId), eq(sosIncidents.triggeredBy, userId), inArray(sosIncidents.status, LIVE)))
      .returning({ safeAt: sosIncidents.safeAt });
    if (!incident) throw new NotFoundException('No live incident you started with this id');
    await this.db.insert(auditLog).values({ actorId: userId, action: 'sos.marked_safe', target: `sos:${incidentId}` });
    this.realtime.notifyStaff('sos.safe', { id: incidentId, safeAt: incident.safeAt });
    return { status: 'open' as const, safeAt: incident.safeAt };
  }

  /** The driver's publish-only token for the SOS video room. */
  async streamToken(driverId: string, incidentId: string) {
    const incident = await this.liveIncidentOf(driverId, incidentId);
    if (incident.driverId !== driverId) throw new ForbiddenException('Only the driver streams video');
    return { url: this.liveKit.url, room: room(incidentId), token: await this.liveKit.token(room(incidentId), driverId, 'publish') };
  }

  /** A direct-to-R2 upload slot for one recording chunk from a participant's phone. */
  async recordingUpload(userId: string, incidentId: string, file: RecordingUpload) {
    // Live, or closed in the last 10 minutes: the phone's last chunk is still uploading when the desk closes it.
    const [incident] = await this.db
      .select({ id: sosIncidents.id })
      .from(sosIncidents)
      .where(
        and(
          eq(sosIncidents.id, incidentId),
          or(eq(sosIncidents.riderId, userId), eq(sosIncidents.driverId, userId)),
          or(inArray(sosIncidents.status, LIVE), gt(sosIncidents.closedAt, new Date(Date.now() - UPLOAD_AFTER_CLOSE_MS))),
        ),
      );
    if (!incident) throw new NotFoundException('No live incident of yours with this id');
    const [{ n }] = await this.db
      .select({ n: count() })
      .from(recordings)
      .where(and(eq(recordings.incidentId, incidentId), eq(recordings.userId, userId)));
    if (n >= MAX_RECORDINGS_PER_USER) throw new ConflictException('Recording limit reached for this incident');

    const id = randomUUID();
    const r2Key = `sos/${incidentId}/${userId}/${id}.${file.contentType.split('/')[1]}`;
    const uploadUrl = await this.storage.uploadUrl(r2Key, file.contentType, file.sizeBytes);
    await this.db.insert(recordings).values({
      id,
      incidentId,
      userId,
      r2Key,
      contentType: file.contentType,
      sizeBytes: file.sizeBytes,
      expiresAt: new Date(Date.now() + RECORDING_DAYS * DAY_MS),
    });
    return { recordingId: id, uploadUrl, method: 'PUT', headers: { 'content-type': file.contentType, 'content-length': String(file.sizeBytes) } };
  }

  // ---------- Public tracking link (sent to trusted contacts) ----------

  /** The public tracking page: an SOS link, or a "share my trip" link. */
  async track(token: string) {
    const [incident] = await this.db.select().from(sosIncidents).where(eq(sosIncidents.trackTokenHash, sha256(token)));
    if (!incident) return this.trackSharedTrip(token);
    if (incident.status === 'closed') throw new GoneException('This emergency has been closed');
    const latest = async (userId: string) => {
      const [p] = await this.db
        .select({ lat: sosLocations.lat, lng: sosLocations.lng, at: sosLocations.at })
        .from(sosLocations)
        .where(and(eq(sosLocations.incidentId, incident.id), eq(sosLocations.userId, userId)))
        .orderBy(desc(sosLocations.at))
        .limit(1);
      return p ?? null;
    };
    // No names, phones or ids: just where they are.
    return {
      kind: 'sos' as const,
      status: incident.status,
      openedAt: incident.openedAt,
      rider: await latest(incident.riderId),
      driver: await latest(incident.driverId),
    };
  }

  /** What family see: the car to look for, where it's going, where it is. No phones, no ids, no rider name. */
  private async trackSharedTrip(token: string) {
    const [row] = await this.db
      .select({ trip: trips, request: rideRequests, driver: driverApplications, at: driverLocations })
      .from(tripShares)
      .innerJoin(trips, eq(trips.id, tripShares.tripId))
      .innerJoin(rideRequests, eq(rideRequests.id, trips.rideRequestId))
      .innerJoin(driverApplications, eq(driverApplications.userId, trips.driverId))
      .leftJoin(driverLocations, eq(driverLocations.driverId, trips.driverId))
      .where(eq(tripShares.tokenHash, sha256(token)));
    if (!row) throw new NotFoundException();
    if (!(ACTIVE_TRIP as readonly string[]).includes(row.trip.status)) throw new GoneException('This trip has ended');
    const d = row.driver;
    return {
      kind: 'trip' as const,
      status: row.trip.status,
      startedAt: row.trip.startedAt,
      pickupAddress: row.request.pickupAddress,
      dropoffAddress: row.request.dropoffAddress,
      driverFirstName: d.fullName.split(' ')[0],
      vehicle: `${d.vehicleColor} ${d.vehicleMake} ${d.vehicleModel} · ${d.vehiclePlate}`,
      driver: row.at ? { lat: row.at.lat, lng: row.at.lng, at: row.at.updatedAt } : null,
    };
  }

  // ---------- Safety desk ----------

  /**
   * Live SOS events for one dashboard session (Server-Sent Events). The guard checked the session once, at the
   * start; this re-checks it every 30 s and ends the stream once it is gone (signed out, role changed or removed,
   * 30 min idle, 12 h old). A ping every 25 s keeps proxies from closing a quiet stream. The browser reconnects
   * after the 10-minute cap, through the guard again.
   */
  staffStream(session: SessionRecord): Observable<MessageEvent> {
    const ended = interval(30_000).pipe(
      switchMap(() => this.sessionStillSafety(session.id)),
      filter((ok) => !ok),
    );
    return merge(
      this.realtime.staffEvents.pipe(
        filter((e) => e.event.startsWith('sos.')),
        map((e): MessageEvent => ({ type: e.event, data: e.payload as object })),
      ),
      interval(25_000).pipe(map((): MessageEvent => ({ type: 'ping', data: {} }))),
    ).pipe(startWith<MessageEvent>({ type: 'ready', data: {} }), takeUntil(merge(ended, timer(10 * 60_000), this.realtime.shuttingDown)));
  }

  /** Read without touching the session: a stream must not keep an idle agent signed in. */
  private async sessionStillSafety(sessionId: string) {
    const s = await this.authStorage.sessions.getSession(sessionId);
    const now = Date.now();
    if (!s || s.mfa !== 'verified' || s.expiresAt.getTime() <= now || s.lastActiveAt.getTime() <= now - STAFF_IDLE_MS) return false;
    const [user] = await this.db.select({ role: users.role }).from(users).where(eq(users.id, s.userId));
    return user?.role === 'safety' || user?.role === 'admin';
  }

  list(status: (typeof sosIncidents.status.enumValues)[number], page: number) {
    return this.db
      .select({
        id: sosIncidents.id,
        tripId: sosIncidents.tripId,
        status: sosIncidents.status,
        agentId: sosIncidents.agentId,
        outcome: sosIncidents.outcome,
        openedAt: sosIncidents.openedAt,
        safeAt: sosIncidents.safeAt,
        driverSuspendedAt: sosIncidents.driverSuspendedAt,
      })
      .from(sosIncidents)
      .where(eq(sosIncidents.status, status))
      .orderBy(status === 'closed' ? desc(sosIncidents.openedAt) : asc(sosIncidents.openedAt))
      .limit(50)
      .offset((page - 1) * 50);
  }

  /** Full incident for the agent: phones to call, the car to look for, the trail, the recordings. Audit-logged. */
  async detail(staff: Staff, incidentId: string) {
    const rider = alias(users, 'rider');
    const driver = alias(users, 'driver');
    const [row] = await this.db
      .select({ incident: sosIncidents, riderPhone: rider.phone, driverPhone: driver.phone, application: driverApplications })
      .from(sosIncidents)
      .innerJoin(rider, eq(rider.id, sosIncidents.riderId))
      .innerJoin(driver, eq(driver.id, sosIncidents.driverId))
      .innerJoin(driverApplications, eq(driverApplications.userId, sosIncidents.driverId))
      .where(eq(sosIncidents.id, incidentId));
    if (!row) throw new NotFoundException();
    this.notInvolved(staff, row.incident);

    const [trail, files] = await Promise.all([
      this.db
        .select({ userId: sosLocations.userId, lat: sosLocations.lat, lng: sosLocations.lng, at: sosLocations.at })
        .from(sosLocations)
        .where(eq(sosLocations.incidentId, incidentId))
        .orderBy(desc(sosLocations.at))
        .limit(200),
      this.db
        .select({ id: recordings.id, userId: recordings.userId, contentType: recordings.contentType, sizeBytes: recordings.sizeBytes, legalHold: recordings.legalHold, createdAt: recordings.createdAt })
        .from(recordings)
        .where(eq(recordings.incidentId, incidentId))
        .orderBy(asc(recordings.createdAt)),
    ]);
    await this.audit(staff, 'sos.viewed', `sos:${incidentId}`);
    const { trackTokenHash: _hash, ...incident } = row.incident;
    return {
      ...incident,
      rider: { id: incident.riderId, phone: row.riderPhone },
      driver: { id: incident.driverId, phone: row.driverPhone, ...driverCard(row.application), suspendedAt: row.application.suspendedAt },
      trail,
      recordings: files,
    };
  }

  /**
   * What the open incident page refreshes every few seconds: status and the trail. Not audit-logged per call;
   * opening the incident (detail) already was, and the trail holds nothing that view didn't.
   */
  async live(staff: Staff, incidentId: string) {
    const [incident] = await this.db.select().from(sosIncidents).where(eq(sosIncidents.id, incidentId));
    if (!incident) throw new NotFoundException();
    this.notInvolved(staff, incident);
    const trail = await this.db
      .select({ userId: sosLocations.userId, lat: sosLocations.lat, lng: sosLocations.lng, at: sosLocations.at })
      .from(sosLocations)
      .where(eq(sosLocations.incidentId, incidentId))
      .orderBy(desc(sosLocations.at))
      .limit(200);
    return { status: incident.status, agentId: incident.agentId, driverSuspendedAt: incident.driverSuspendedAt, trail };
  }

  async accept(staff: Staff, incidentId: string) {
    const [incident] = await this.db
      .update(sosIncidents)
      .set({ status: 'accepted', agentId: staff.id, acceptedAt: new Date() })
      .where(and(eq(sosIncidents.id, incidentId), eq(sosIncidents.status, 'open'), this.notParty(staff)))
      .returning();
    if (!incident) throw new ConflictException('Only an open incident you are not part of can be accepted');
    await this.audit(staff, 'sos.accepted', `sos:${incidentId}`);
    this.realtime.notifyStaff('sos.accepted', { id: incidentId, agentId: staff.id });
    return { id: incident.id, status: incident.status, agentId: incident.agentId };
  }

  /** Subscribe-only token for the driver's live video. Watching is audit-logged. */
  async watchToken(staff: Staff, incidentId: string) {
    const [incident] = await this.db
      .select()
      .from(sosIncidents)
      .where(and(eq(sosIncidents.id, incidentId), inArray(sosIncidents.status, LIVE)));
    if (!incident) throw new NotFoundException('No live incident with this id');
    this.notInvolved(staff, incident);
    await this.audit(staff, 'sos.stream_watched', `sos:${incidentId}`);
    return { url: this.liveKit.url, room: room(incidentId), token: await this.liveKit.token(room(incidentId), `staff:${staff.id}`, 'subscribe') };
  }

  /** A 60-second signed link to one recording. Every view is audit-logged. */
  async recordingUrl(staff: Staff, incidentId: string, recordingId: string) {
    const [row] = await this.db
      .select({ r2Key: recordings.r2Key, incident: sosIncidents })
      .from(recordings)
      .innerJoin(sosIncidents, eq(sosIncidents.id, recordings.incidentId))
      .where(and(eq(recordings.id, recordingId), eq(recordings.incidentId, incidentId)));
    if (!row) throw new NotFoundException();
    this.notInvolved(staff, row.incident);
    await this.audit(staff, 'recording.viewed', `recording:${recordingId}`);
    return { url: await this.storage.signedUrl(row.r2Key), expiresInSeconds: 60 };
  }

  /**
   * The human review (spec 2.4.7). No penalty happens without it:
   * - ban / police_case: the driver stays (or becomes) suspended; police_case also puts the recordings on legal hold.
   * - false_alarm / warning: a suspension this incident caused is lifted.
   */
  async close(staff: Staff, incidentId: string, outcome: Outcome, notes: string) {
    const incident = await this.db.transaction(async (tx) => {
      const [closed] = await tx
        .update(sosIncidents)
        .set({ status: 'closed', outcome, notes, closedAt: new Date(), agentId: sql`coalesce(${sosIncidents.agentId}, ${staff.id})` })
        .where(and(eq(sosIncidents.id, incidentId), inArray(sosIncidents.status, LIVE), this.notParty(staff)))
        .returning();
      if (!closed) throw new ConflictException('Only a live incident you are not part of can be closed');

      const ours = and(eq(driverApplications.userId, closed.driverId), eq(driverApplications.suspendedReason, suspensionReason(incidentId, 'stream_lost')));
      if (outcome === 'ban' || outcome === 'police_case') {
        await tx
          .update(driverApplications)
          .set({ suspendedAt: new Date(), suspendedReason: suspensionReason(incidentId, outcome) })
          .where(eq(driverApplications.userId, closed.driverId));
        await tx.update(driverLocations).set({ online: false }).where(eq(driverLocations.driverId, closed.driverId));
      } else {
        await tx.update(driverApplications).set({ suspendedAt: null, suspendedReason: null }).where(ours);
      }
      if (outcome === 'police_case') await tx.update(recordings).set({ legalHold: true }).where(eq(recordings.incidentId, incidentId));
      await tx.insert(auditLog).values({ actorId: staff.id, action: `sos.closed.${outcome}`, target: `sos:${incidentId}`, ip: staff.ip });
      return closed;
    });
    this.realtime.notifyStaff('sos.closed', { id: incidentId, outcome });
    this.realtime.notify([incident.riderId, incident.driverId], 'sos.closed', { incidentId });
    return { id: incident.id, status: incident.status, outcome: incident.outcome };
  }

  // ---------- Jobs ----------

  /** Every few seconds: is each live incident's driver still streaming video? Missing > 60 s -> suspended pending review. */
  async checkStreams(now = new Date()) {
    const live = await this.db
      .select()
      .from(sosIncidents)
      .where(and(inArray(sosIncidents.status, LIVE), isNull(sosIncidents.driverSuspendedAt)));
    let suspended = 0;
    for (const incident of live) {
      const streaming = await this.liveKit.isPublishingVideo(room(incident.id), incident.driverId);
      if (streaming === null) continue; // LiveKit unreachable: never punish a driver for our outage
      if (streaming) {
        await this.db.update(sosIncidents).set({ driverStreamSeenAt: now }).where(eq(sosIncidents.id, incident.id));
        await this.ensureDriverRecording(incident, now);
        continue;
      }
      const lastSeen = incident.driverStreamSeenAt ?? incident.openedAt; // the driver gets 60 s to start
      if (now.getTime() - lastSeen.getTime() <= STREAM_GRACE_MS) continue;
      if (await this.suspendForLostStream(incident, now)) suspended++;
    }
    return suspended;
  }

  /**
   * The driver's video is recorded on the server (LiveKit Egress -> R2), not on the phone: the phone's camera is busy
   * streaming. A recording ends when the driver drops off; the next check after they're back starts a new file.
   */
  private async ensureDriverRecording(incident: Incident, now: Date) {
    if ((await this.liveKit.isRecording(room(incident.id))) !== false) return; // running, or can't tell
    const r2Key = `sos/${incident.id}/${incident.driverId}/server-${now.getTime()}.mp4`;
    if (!(await this.liveKit.startRecording(room(incident.id), incident.driverId, r2Key))) {
      this.logger.error(`SOS ${incident.id}: could not start the server recording`);
      return;
    }
    await this.db.insert(recordings).values({
      incidentId: incident.id,
      userId: incident.driverId,
      r2Key,
      contentType: 'video/mp4',
      sizeBytes: 0, // unknown until Egress finishes; 0 marks a server recording
      expiresAt: new Date(now.getTime() + RECORDING_DAYS * DAY_MS),
    });
  }

  private async suspendForLostStream(incident: Incident, now: Date) {
    const done = await this.db.transaction(async (tx) => {
      const [marked] = await tx
        .update(sosIncidents)
        .set({ driverSuspendedAt: now })
        .where(and(eq(sosIncidents.id, incident.id), isNull(sosIncidents.driverSuspendedAt), inArray(sosIncidents.status, LIVE)))
        .returning({ id: sosIncidents.id });
      if (!marked) return false;
      // An earlier suspension (e.g. a ban) is kept, not overwritten.
      await tx
        .update(driverApplications)
        .set({ suspendedAt: now, suspendedReason: suspensionReason(incident.id, 'stream_lost') })
        .where(and(eq(driverApplications.userId, incident.driverId), isNull(driverApplications.suspendedAt)));
      await tx.update(driverLocations).set({ online: false }).where(eq(driverLocations.driverId, incident.driverId));
      return true;
    });
    if (done) {
      this.logger.warn(`SOS ${incident.id}: driver ${incident.driverId} video missing > 60 s, suspended pending review`);
      this.realtime.notifyStaff('sos.stream_lost', { id: incident.id, driverId: incident.driverId });
      this.realtime.notify([incident.driverId], 'driver.suspended', { reason: 'SOS video stopped. A safety agent will review.' });
    }
    return done;
  }

  /** Daily: recordings older than 30 days go, unless on legal hold or their incident is still open. */
  async purgeRecordings(now = new Date()) {
    const expired = await this.db
      .select({ id: recordings.id, r2Key: recordings.r2Key })
      .from(recordings)
      .innerJoin(sosIncidents, eq(sosIncidents.id, recordings.incidentId))
      .where(and(lt(recordings.expiresAt, now), eq(recordings.legalHold, false), eq(sosIncidents.status, 'closed')));
    let purged = 0;
    for (const r of expired) {
      try {
        await this.storage.remove(r.r2Key); // file first: a failed delete leaves the row, so the next run retries
        await this.db.delete(recordings).where(eq(recordings.id, r.id));
        purged++;
      } catch (error) {
        this.logger.error(`Recording purge failed for ${r.id}`, error as Error);
      }
    }
    return purged;
  }

  // ---------- Helpers ----------

  /** A not-closed incident the user is the rider or driver of. Anyone else's is simply not found. */
  private async liveIncidentOf(userId: string, incidentId: string) {
    const [incident] = await this.db
      .select()
      .from(sosIncidents)
      .where(
        and(
          eq(sosIncidents.id, incidentId),
          or(eq(sosIncidents.riderId, userId), eq(sosIncidents.driverId, userId)),
          inArray(sosIncidents.status, LIVE),
        ),
      );
    if (!incident) throw new NotFoundException('No live incident of yours with this id');
    return incident;
  }

  /** The rider's contacts always; the driver's own contacts too when the driver pressed SOS. Up to 5 each. */
  private async alertContacts(trip: { riderId: string; driverId: string }, pressedBy: string, token: string) {
    const link = new URL(`/t/${token}`, this.config.TRACKING_BASE_URL).toString();
    const tail = `Live location: ${link} . Our safety desk is responding. Call 15 if needed.`;
    const [rider] = await this.db.select({ phone: users.phone }).from(users).where(eq(users.id, trip.riderId));
    const notes = [
      {
        of: trip.riderId,
        message: pressedBy === trip.riderId ? `EMERGENCY: ${rider.phone} pressed SOS during a ride. ${tail}` : `EMERGENCY: SOS was pressed during ${rider.phone}'s ride. ${tail}`,
      },
    ];
    if (pressedBy === trip.driverId) {
      const [driver] = await this.db.select({ phone: users.phone }).from(users).where(eq(users.id, trip.driverId));
      notes.push({ of: trip.driverId, message: `EMERGENCY: ${driver.phone} pressed SOS during a ride they were driving. ${tail}` });
    }
    for (const { of, message } of notes)
      for (const c of await this.contacts(of)) {
        try {
          await this.sms.send(c.phone, message);
        } catch (error) {
          this.logger.error(`SOS contact SMS failed for user ${of}`, error as Error);
        }
      }
  }

  /** Staff never handle an incident they are the rider or driver of. */
  private notInvolved(staff: Staff, incident: Incident) {
    if (staff.id === incident.riderId || staff.id === incident.driverId) throw new ForbiddenException('You are part of this incident');
  }

  private notParty(staff: Staff) {
    return and(ne(sosIncidents.riderId, staff.id), ne(sosIncidents.driverId, staff.id));
  }

  private audit(staff: Staff, action: string, target: string) {
    return this.db.insert(auditLog).values({ actorId: staff.id, action, target, ip: staff.ip });
  }
}

/** What the rider or driver sees: no tracking token, no other party's details. */
function participantView(incident: Incident, userId: string) {
  return { id: incident.id, tripId: incident.tripId, status: incident.status, openedAt: incident.openedAt, role: incident.riderId === userId ? 'rider' : 'driver' };
}
