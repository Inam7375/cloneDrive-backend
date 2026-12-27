import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { stripImageMetadata } from '../common/image-meta.js';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, asc, count, eq, gt, inArray, isNull, max, or, sql } from 'drizzle-orm';
import { FieldCipher } from '../common/field-cipher.js';
import { isUniqueViolation, type Database } from '../db/database.js';
import { APPLICATION_STATUSES, auditLog, DOCUMENT_TYPES, driverApplications, driverDocuments, fakeGpsFlags, users, vehicleDocuments, vehicles } from '../db/schema.js';
import { GENDER_MISMATCH } from '../users/profile.js';
import { detectContentType, DocumentStorage } from './document-storage.js';
import type { ApplicationDetails } from './driver-registration.schemas.js';
import { RealtimeGateway } from '../realtime/realtime.gateway.js';

type Application = typeof driverApplications.$inferSelect;
type DocumentType = (typeof DOCUMENT_TYPES)[number];
// The Terms say no police character certificate is needed (owner, 22 Dec 2026); it can still be uploaded.
const REQUIRED_DOCUMENTS = DOCUMENT_TYPES.filter((t) => t !== 'police_certificate');
type Reviewer = { id: string; ip: string | undefined };

const EDITABLE = ['draft', 'rejected'] as const;
const IN_REVIEW = ['submitted', 'on_hold'] as const;
const PAGE_SIZE = 50;

@Injectable()
export class DriverRegistrationService {
  constructor(
    @InjectDrizzle() private readonly db: Database,
    private readonly cipher: FieldCipher,
    private readonly storage: DocumentStorage,
    private readonly realtime: RealtimeGateway,
  ) {}

  // ---- Driver side ----

  async get(userId: string) {
    const [application] = await this.db.select().from(driverApplications).where(eq(driverApplications.userId, userId));
    const documents = await this.documents(userId);
    return {
      application: application ? this.publicView(application) : null,
      documents,
      missingDocuments: REQUIRED_DOCUMENTS.filter((t) => !documents.some((d) => d.type === t)),
    };
  }

  /** Create or edit the application. Editing a rejected one puts it back to draft. */
  async saveDetails(userId: string, { cnic, recordingConsent: _consent, ...details }: ApplicationDetails) {
    // One gender per person: the profile's (set once, it gates women-only rides) and the reviewed application's.
    const [me] = await this.db.select({ gender: users.gender }).from(users).where(eq(users.id, userId));
    if (me?.gender && me.gender !== details.gender) throw new ConflictException(GENDER_MISMATCH);
    const now = new Date();
    const values = {
      ...details,
      cnicEncrypted: this.cipher.encrypt(cnic),
      cnicHash: this.cipher.hash(cnic),
      recordingConsentAt: now,
      status: 'draft' as const,
      rejectionReason: null,
      updatedAt: now,
    };
    let row: Application | undefined;
    try {
      [row] = await this.db
        .insert(driverApplications)
        .values({ userId, ...values })
        .onConflictDoUpdate({
          target: driverApplications.userId,
          set: values,
          setWhere: inArray(driverApplications.status, EDITABLE),
        })
        .returning();
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictException('This CNIC is already registered');
      throw error;
    }
    if (!row) throw new ConflictException('Application is under review or already approved');
    if (!me?.gender) await this.db.update(users).set({ gender: details.gender }).where(and(eq(users.id, userId), isNull(users.gender)));
    return this.publicView(row);
  }

  async uploadDocument(userId: string, type: DocumentType, file: Express.Multer.File | undefined) {
    const [application] = await this.db
      .select({ status: driverApplications.status })
      .from(driverApplications)
      .where(eq(driverApplications.userId, userId));
    if (application && !(EDITABLE as readonly string[]).includes(application.status)) {
      throw new ConflictException('Application is under review or already approved');
    }
    return this.storeDocument(userId, type, file);
  }

  private async storeDocument(userId: string, type: DocumentType, file: Express.Multer.File | undefined) {
    if (!file) throw new BadRequestException('file is required');
    const contentType = detectContentType(file.buffer);
    if (!contentType) throw new UnsupportedMediaTypeException('Only JPEG, PNG or PDF files are accepted');
    const storageKey = `drivers/${userId}/${type}`; // server-chosen key: re-upload replaces, no client path input
    // The selfie is shown to riders: no GPS or device data may ride along with it.
    const body = stripImageMetadata(file.buffer, contentType);
    await this.storage.put(storageKey, body, contentType);
    const doc = { storageKey, contentType, sizeBytes: body.length, uploadedAt: new Date() };
    await this.db
      .insert(driverDocuments)
      .values({ userId, type, ...doc })
      .onConflictDoUpdate({ target: [driverDocuments.userId, driverDocuments.type], set: doc });
    return { type, contentType, sizeBytes: doc.sizeBytes, uploadedAt: doc.uploadedAt };
  }

  async submit(userId: string) {
    const documents = await this.documents(userId);
    const missing = REQUIRED_DOCUMENTS.filter((t) => !documents.some((d) => d.type === t));
    if (missing.length) throw new BadRequestException(`Missing documents: ${missing.join(', ')}`);

    const now = new Date();
    const [row] = await this.db
      .update(driverApplications)
      .set({ status: 'submitted', submittedAt: now, updatedAt: now, rejectedDocuments: null })
      .where(and(eq(driverApplications.userId, userId), eq(driverApplications.status, 'draft')))
      .returning();
    if (!row) throw new ConflictException('No draft application to submit');
    return this.publicView(row);
  }

  // ---- Staff side ----

  list(status: Application['status'], page: number, search?: string) {
    const like = search && `%${search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`; // user text matched literally
    return this.db
      .select({
        userId: driverApplications.userId,
        fullName: driverApplications.fullName,
        phone: users.phone,
        vehicleType: driverApplications.vehicleType,
        vehiclePlate: driverApplications.vehiclePlate,
        gender: driverApplications.gender,
        status: driverApplications.status,
        submittedAt: driverApplications.submittedAt,
        reviewedAt: driverApplications.reviewedAt,
        heldAt: driverApplications.heldAt,
      })
      .from(driverApplications)
      .innerJoin(users, eq(users.id, driverApplications.userId))
      .where(
        and(
          eq(driverApplications.status, status),
          like ? or(sql`${driverApplications.fullName} ilike ${like}`, sql`${users.phone} like ${like}`, sql`${driverApplications.vehiclePlate} ilike ${like}`) : undefined,
        ),
      )
      .orderBy(asc(driverApplications.submittedAt), asc(driverApplications.userId))
      .limit(PAGE_SIZE)
      .offset((page - 1) * PAGE_SIZE);
  }

  /** How many applications are in each status (the review queue's tabs). */
  async counts() {
    const rows = await this.db.select({ status: driverApplications.status, n: count() }).from(driverApplications).groupBy(driverApplications.status);
    return Object.fromEntries(APPLICATION_STATUSES.map((s) => [s, rows.find((r) => r.status === s)?.n ?? 0]));
  }

  /** Pause the review with a staff-only note; approve, reject or resume later. */
  async hold(reviewer: Reviewer, userId: string, note: string) {
    const now = new Date();
    const [row] = await this.db
      .update(driverApplications)
      .set({ status: 'on_hold', holdNote: note, heldBy: reviewer.id, heldAt: now, updatedAt: now })
      .where(and(eq(driverApplications.userId, userId), inArray(driverApplications.status, IN_REVIEW)))
      .returning();
    if (!row) throw new ConflictException('Only an application under review can be put on hold');
    await this.audit(this.db, reviewer, 'driver_application.on_hold', userId);
    return { userId, status: row.status };
  }

  /** Back to the queue (on hold → submitted). The note stays for the record. */
  async resume(reviewer: Reviewer, userId: string) {
    const [row] = await this.db
      .update(driverApplications)
      .set({ status: 'submitted', updatedAt: new Date() })
      .where(and(eq(driverApplications.userId, userId), eq(driverApplications.status, 'on_hold')))
      .returning();
    if (!row) throw new ConflictException('This application is not on hold');
    await this.audit(this.db, reviewer, 'driver_application.resumed', userId);
    return { userId, status: row.status };
  }

  /** Staff replace a document for the driver (e.g. a clearer photo sent on WhatsApp) while it's under review. */
  async staffUpload(reviewer: Reviewer, userId: string, type: DocumentType, file: Express.Multer.File | undefined) {
    const [application] = await this.db
      .select({ status: driverApplications.status })
      .from(driverApplications)
      .where(eq(driverApplications.userId, userId));
    if (!application) throw new NotFoundException();
    if (!(IN_REVIEW as readonly string[]).includes(application.status))
      throw new ConflictException('Documents can only be replaced while the application is under review');
    const doc = await this.storeDocument(userId, type, file);
    await this.audit(this.db, reviewer, `driver_application.document_replaced:${type}`, userId);
    return doc;
  }

  /** Full record with the CNIC in clear and document links. Every view is audit-logged. */
  async review(reviewer: Reviewer, userId: string) {
    const [application] = await this.db.select().from(driverApplications).where(eq(driverApplications.userId, userId));
    if (!application) throw new NotFoundException();
    const documents = await this.db.select().from(driverDocuments).where(eq(driverDocuments.userId, userId));
    await this.audit(this.db, reviewer, 'driver_application.view', userId);
    const [gps] = await this.db
      .select({ count: count(), lastAt: max(fakeGpsFlags.at) })
      .from(fakeGpsFlags)
      .where(and(eq(fakeGpsFlags.driverId, userId), gt(fakeGpsFlags.at, new Date(Date.now() - 30 * 86_400_000))));
    const { cnicEncrypted, cnicHash: _, ...rest } = application;
    return {
      ...rest,
      fakeGpsLast30Days: gps,
      cnic: this.cipher.decrypt(cnicEncrypted),
      documents: await Promise.all(
        documents.map(async ({ storageKey, userId: _u, ...d }) => ({ ...d, url: await this.storage.signedUrl(storageKey) })),
      ),
    };
  }

  approve(reviewer: Reviewer, userId: string) {
    return this.decide(reviewer, userId, { status: 'approved', rejectionReason: null, rejectedDocuments: null });
  }

  reject(reviewer: Reviewer, userId: string, reason: string, documents?: DocumentType[]) {
    return this.decide(reviewer, userId, { status: 'rejected', rejectionReason: reason, rejectedDocuments: documents?.length ? documents : null });
  }

  private async decide(
    reviewer: Reviewer,
    userId: string,
    decision: { status: 'approved' | 'rejected'; rejectionReason: string | null; rejectedDocuments: DocumentType[] | null },
  ) {
    if (reviewer.id === userId) throw new ForbiddenException('Staff cannot review their own application');
    const view = await this.db.transaction(async (tx) => {
      const now = new Date();
      const [row] = await tx
        .update(driverApplications)
        .set({ ...decision, reviewedBy: reviewer.id, reviewedAt: now, updatedAt: now })
        .where(and(eq(driverApplications.userId, userId), inArray(driverApplications.status, IN_REVIEW)))
        .returning();
      if (!row) throw new ConflictException('Only an application under review can be approved or rejected');
      if (decision.status === 'approved') await this.addFirstVehicle(tx, row);
      await this.audit(tx, reviewer, `driver_application.${decision.status}`, userId);
      return this.publicView(row);
    });
    this.realtime.notify([userId], `driver.${decision.status}`, { status: decision.status, rejectionReason: decision.rejectionReason });
    return view;
  }

  /** The application's vehicle becomes the driver's first, active vehicle (GET /driver/vehicles), with its documents. */
  private async addFirstVehicle(tx: Pick<Database, 'insert' | 'update' | 'select'>, a: Application) {
    const [vehicle] = await tx
      .insert(vehicles)
      .values({
        driverId: a.userId,
        status: 'approved',
        vehicleType: a.vehicleType,
        plate: a.vehiclePlate,
        make: a.vehicleMake,
        model: a.vehicleModel,
        color: a.vehicleColor,
        year: a.vehicleYear,
        reviewedBy: a.reviewedBy,
        reviewedAt: a.reviewedAt,
        submittedAt: a.submittedAt,
      })
      .returning({ id: vehicles.id });
    const docs = await tx
      .select()
      .from(driverDocuments)
      .where(and(eq(driverDocuments.userId, a.userId), inArray(driverDocuments.type, ['vehicle_registration', 'vehicle_photo'])));
    if (docs.length)
      await tx.insert(vehicleDocuments).values(docs.map(({ userId: _u, ...d }) => ({ ...d, vehicleId: vehicle.id })));
    await tx.update(driverApplications).set({ activeVehicleId: vehicle.id }).where(eq(driverApplications.userId, a.userId));
  }

  private audit(db: Pick<Database, 'insert'>, reviewer: Reviewer, action: string, userId: string) {
    return db.insert(auditLog).values({ actorId: reviewer.id, action, target: `driver:${userId}`, ip: reviewer.ip });
  }

  private documents(userId: string) {
    return this.db
      .select({
        type: driverDocuments.type,
        contentType: driverDocuments.contentType,
        sizeBytes: driverDocuments.sizeBytes,
        uploadedAt: driverDocuments.uploadedAt,
      })
      .from(driverDocuments)
      .where(eq(driverDocuments.userId, userId));
  }

  /** What the driver sees: CNIC masked to its last 4 digits, no hashes or reviewer ids. */
  private publicView({ cnicEncrypted, cnicHash: _h, reviewedBy: _r, holdNote: _n, heldBy: _b, heldAt: _a, ...rest }: Application) {
    // The driver sees an application on hold as still waiting for review.
    return { ...rest, status: rest.status === 'on_hold' ? ('submitted' as const) : rest.status, cnicMasked: `*********${this.cipher.decrypt(cnicEncrypted).slice(-4)}` };
  }
}
