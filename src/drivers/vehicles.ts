import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  Injectable,
  Ip,
  NotFoundException,
  Param,
  Post,
  Put,
  Query,
  UnsupportedMediaTypeException,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { InjectDrizzle } from '@nestjs/drizzle';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import { and, asc, count, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { Staff } from '../auth/auth.js';
import { stripImageMetadata } from '../common/image-meta.js';
import { isUniqueViolation, type Database } from '../db/database.js';
import {
  auditLog,
  driverApplications,
  driverLocations,
  users,
  VEHICLE_DOCUMENT_TYPES,
  VEHICLE_STATUSES,
  VEHICLE_TYPES,
  vehicleDocuments,
  vehicles,
} from '../db/schema.js';
import { RealtimeGateway } from '../realtime/realtime.gateway.js';
import { detectContentType, DocumentStorage } from './document-storage.js';

export const MAX_VEHICLES = 4;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const PAGE_SIZE = 50;
const EDITABLE = ['draft', 'rejected'] as const;

type Vehicle = typeof vehicles.$inferSelect;
type VehicleDocType = (typeof VEHICLE_DOCUMENT_TYPES)[number];
type Reviewer = { id: string; ip: string | undefined };

export const vehicleSchema = z.strictObject({
  vehicleType: z.enum(VEHICLE_TYPES),
  plate: z.string().trim().toUpperCase().regex(/^[A-Z0-9 -]{2,15}$/, 'invalid plate'),
  make: z.string().trim().min(1).max(40),
  model: z.string().trim().min(1).max(40),
  color: z.string().trim().min(1).max(30),
  year: z.int().min(1980).max(new Date().getFullYear() + 1),
});
type VehicleInput = z.infer<typeof vehicleSchema>;
const vehicleDocSchema = z.enum(VEHICLE_DOCUMENT_TYPES);
const activeSchema = z.strictObject({ vehicleId: z.uuid() });
const listSchema = z.strictObject({
  status: z.enum(VEHICLE_STATUSES).default('pending'),
  page: z.coerce.number().int().min(1).max(1000).default(1),
});
const rejectSchema = z.strictObject({
  reason: z.string().trim().min(5).max(500),
  documents: z.array(vehicleDocSchema).max(2).optional(),
});
const idSchema = z.uuid();

@Injectable()
export class VehiclesService {
  constructor(
    @InjectDrizzle() private readonly db: Database,
    private readonly storage: DocumentStorage,
    private readonly realtime: RealtimeGateway,
  ) {}

  // ---- Driver ----

  async list(driverId: string) {
    const [app] = await this.db
      .select({ activeVehicleId: driverApplications.activeVehicleId, lockedUntil: driverApplications.vehicleLockedUntil })
      .from(driverApplications)
      .where(eq(driverApplications.userId, driverId));
    const rows = await this.db.select().from(vehicles).where(eq(vehicles.driverId, driverId)).orderBy(asc(vehicles.createdAt));
    const docs = rows.length
      ? await this.db
          .select({ vehicleId: vehicleDocuments.vehicleId, type: vehicleDocuments.type, uploadedAt: vehicleDocuments.uploadedAt })
          .from(vehicleDocuments)
          .where(inArray(vehicleDocuments.vehicleId, rows.map((v) => v.id)))
      : [];
    const lockedUntil = app?.lockedUntil && app.lockedUntil > new Date() ? app.lockedUntil : null;
    return {
      max: MAX_VEHICLES,
      activeVehicleId: app?.activeVehicleId ?? null,
      lockedUntil,
      vehicles: rows.map((v) => {
        const documents = docs.filter((d) => d.vehicleId === v.id).map(({ vehicleId: _v, ...d }) => d);
        return {
          ...view(v),
          documents,
          missingDocuments: VEHICLE_DOCUMENT_TYPES.filter((t) => !documents.some((d) => d.type === t)),
          selected: v.id === app?.activeVehicleId,
        };
      }),
    };
  }

  /** An extra vehicle, after the driver is approved. The first one is part of the driver application. */
  async add(driverId: string, input: VehicleInput) {
    const [app] = await this.db
      .select({ status: driverApplications.status })
      .from(driverApplications)
      .where(eq(driverApplications.userId, driverId));
    if (app?.status !== 'approved')
      throw new ForbiddenException('Finish your driver registration first. Your first vehicle is part of it.');
    const [{ n }] = await this.db.select({ n: count() }).from(vehicles).where(eq(vehicles.driverId, driverId));
    if (n >= MAX_VEHICLES) throw new ConflictException(`You can have up to ${MAX_VEHICLES} vehicles`);
    try {
      const [row] = await this.db.insert(vehicles).values({ driverId, ...input }).returning();
      return view(row);
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictException('You already added a vehicle with this plate');
      throw error;
    }
  }

  async update(driverId: string, id: string, input: VehicleInput) {
    try {
      const [row] = await this.db
        .update(vehicles)
        .set({ ...input, status: 'draft', rejectionReason: null, updatedAt: new Date() })
        .where(and(eq(vehicles.id, id), eq(vehicles.driverId, driverId), inArray(vehicles.status, EDITABLE)))
        .returning();
      if (!row) throw await this.notEditable(driverId, id);
      return view(row);
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictException('You already added a vehicle with this plate');
      throw error;
    }
  }

  async uploadDocument(driverId: string, id: string, type: VehicleDocType, file: Express.Multer.File | undefined) {
    if (!file) throw new BadRequestException('file is required');
    const contentType = detectContentType(file.buffer);
    if (!contentType) throw new UnsupportedMediaTypeException('Only JPEG, PNG or PDF files are accepted');
    const [vehicle] = await this.db
      .select({ status: vehicles.status })
      .from(vehicles)
      .where(and(eq(vehicles.id, id), eq(vehicles.driverId, driverId)));
    if (!vehicle) throw new NotFoundException();
    if (!(EDITABLE as readonly string[]).includes(vehicle.status)) throw await this.notEditable(driverId, id);

    const storageKey = `drivers/${driverId}/vehicles/${id}/${type}`; // server-chosen key, re-upload replaces
    const body = stripImageMetadata(file.buffer, contentType);
    await this.storage.put(storageKey, body, contentType);
    const doc = { storageKey, contentType, sizeBytes: body.length, uploadedAt: new Date() };
    await this.db
      .insert(vehicleDocuments)
      .values({ vehicleId: id, type, ...doc })
      .onConflictDoUpdate({ target: [vehicleDocuments.vehicleId, vehicleDocuments.type], set: doc });
    return { type, contentType, sizeBytes: doc.sizeBytes, uploadedAt: doc.uploadedAt };
  }

  async submit(driverId: string, id: string) {
    if (!(await this.owned(driverId, id))) throw new NotFoundException();
    const docs = await this.db.select({ type: vehicleDocuments.type }).from(vehicleDocuments).where(eq(vehicleDocuments.vehicleId, id));
    const missing = VEHICLE_DOCUMENT_TYPES.filter((t) => !docs.some((d) => d.type === t));
    if (missing.length) throw new BadRequestException(`Missing documents: ${missing.join(', ')}`);
    const now = new Date();
    const [row] = await this.db
      .update(vehicles)
      .set({ status: 'pending', submittedAt: now, updatedAt: now, rejectedDocuments: null })
      .where(and(eq(vehicles.id, id), eq(vehicles.driverId, driverId), inArray(vehicles.status, EDITABLE)))
      .returning();
    if (!row) throw new ConflictException('This vehicle is under review or already approved');
    this.realtime.notifyStaff('vehicle.submitted', { id: row.id, driverId });
    return view(row);
  }

  /** Pick the approved vehicle to drive before going online. Locked from going online until 04:00. */
  async setActive(driverId: string, vehicleId: string) {
    const [vehicle] = await this.db
      .select()
      .from(vehicles)
      .where(and(eq(vehicles.id, vehicleId), eq(vehicles.driverId, driverId), eq(vehicles.status, 'approved')));
    if (!vehicle) throw new NotFoundException('No approved vehicle with this id');
    const [app] = await this.db
      .select({ activeVehicleId: driverApplications.activeVehicleId, lockedUntil: driverApplications.vehicleLockedUntil })
      .from(driverApplications)
      .where(and(eq(driverApplications.userId, driverId), eq(driverApplications.status, 'approved')));
    if (!app) throw new ForbiddenException('Only approved drivers can pick a vehicle');
    if (app.activeVehicleId === vehicleId) return this.list(driverId);
    if (app.lockedUntil && app.lockedUntil > new Date())
      throw new ConflictException('Your vehicle is locked for this shift. You can change it after 4:00 AM.');
    const [location] = await this.db
      .select({ online: driverLocations.online })
      .from(driverLocations)
      .where(eq(driverLocations.driverId, driverId));
    if (location?.online) throw new ConflictException('Go offline first');
    await this.db
      .update(driverApplications)
      .set({
        activeVehicleId: vehicle.id,
        vehicleType: vehicle.vehicleType,
        vehiclePlate: vehicle.plate,
        vehicleMake: vehicle.make,
        vehicleModel: vehicle.model,
        vehicleColor: vehicle.color,
        vehicleYear: vehicle.year,
        updatedAt: new Date(),
      })
      .where(eq(driverApplications.userId, driverId));
    return this.list(driverId);
  }

  // ---- Staff ----

  listForReview(status: Vehicle['status'], page: number) {
    return this.db
      .select({
        id: vehicles.id,
        driverId: vehicles.driverId,
        driverName: driverApplications.fullName,
        vehicleType: vehicles.vehicleType,
        plate: vehicles.plate,
        status: vehicles.status,
        submittedAt: vehicles.submittedAt,
      })
      .from(vehicles)
      .innerJoin(driverApplications, eq(driverApplications.userId, vehicles.driverId))
      .where(eq(vehicles.status, status))
      .orderBy(asc(vehicles.submittedAt), asc(vehicles.id))
      .limit(PAGE_SIZE)
      .offset((page - 1) * PAGE_SIZE);
  }

  /** With 60-second document links. Every view is audit-logged. */
  async review(reviewer: Reviewer, id: string) {
    const [row] = await this.db
      .select({ vehicle: vehicles, driverName: driverApplications.fullName, phone: users.phone })
      .from(vehicles)
      .innerJoin(driverApplications, eq(driverApplications.userId, vehicles.driverId))
      .innerJoin(users, eq(users.id, vehicles.driverId))
      .where(eq(vehicles.id, id));
    if (!row) throw new NotFoundException();
    const docs = await this.db.select().from(vehicleDocuments).where(eq(vehicleDocuments.vehicleId, id));
    await this.audit(this.db, reviewer, 'vehicle.view', id);
    return {
      ...row.vehicle,
      driverName: row.driverName,
      documents: await Promise.all(
        docs.map(async ({ storageKey, vehicleId: _v, ...d }) => ({ ...d, url: await this.storage.signedUrl(storageKey) })),
      ),
    };
  }

  approve(reviewer: Reviewer, id: string) {
    return this.decide(reviewer, id, { status: 'approved', rejectionReason: null, rejectedDocuments: null });
  }

  reject(reviewer: Reviewer, id: string, reason: string, documents?: VehicleDocType[]) {
    return this.decide(reviewer, id, { status: 'rejected', rejectionReason: reason, rejectedDocuments: documents?.length ? documents : null });
  }

  private async decide(
    reviewer: Reviewer,
    id: string,
    decision: { status: 'approved' | 'rejected'; rejectionReason: string | null; rejectedDocuments: VehicleDocType[] | null },
  ) {
    const row = await this.db.transaction(async (tx) => {
      const now = new Date();
      const [updated] = await tx
        .update(vehicles)
        .set({ ...decision, reviewedBy: reviewer.id, reviewedAt: now, updatedAt: now })
        .where(and(eq(vehicles.id, id), eq(vehicles.status, 'pending')))
        .returning();
      if (!updated) throw new ConflictException('Only a pending vehicle can be reviewed');
      if (updated.driverId === reviewer.id) throw new ForbiddenException('Staff cannot review their own vehicle');
      await this.audit(tx, reviewer, `vehicle.${decision.status}`, id);
      return updated;
    });
    this.realtime.notify([row.driverId], 'driver.vehicle', { id: row.id, status: row.status, rejectionReason: row.rejectionReason });
    return view(row);
  }

  private audit(db: Pick<Database, 'insert'>, reviewer: Reviewer, action: string, id: string) {
    return db.insert(auditLog).values({ actorId: reviewer.id, action, target: `vehicle:${id}`, ip: reviewer.ip });
  }

  private async owned(driverId: string, id: string) {
    const [v] = await this.db.select({ id: vehicles.id }).from(vehicles).where(and(eq(vehicles.id, id), eq(vehicles.driverId, driverId)));
    return !!v;
  }

  private async notEditable(driverId: string, id: string) {
    return (await this.owned(driverId, id))
      ? new ConflictException('This vehicle is under review or already approved')
      : new NotFoundException();
  }
}

/** What the driver sees: no reviewer id. */
function view({ reviewedBy: _r, ...v }: Vehicle) {
  return v;
}

@Controller('driver')
export class DriverVehiclesController {
  constructor(private readonly vehicles: VehiclesService) {}

  @Get('vehicles')
  list(@CurrentUser('id') driverId: string) {
    return this.vehicles.list(driverId);
  }

  @Post('vehicles')
  add(@CurrentUser('id') driverId: string, @Body({ schema: vehicleSchema }) body: VehicleInput) {
    return this.vehicles.add(driverId, body);
  }

  @Put('vehicles/:id')
  update(
    @CurrentUser('id') driverId: string,
    @Param('id', { schema: idSchema }) id: string,
    @Body({ schema: vehicleSchema }) body: VehicleInput,
  ) {
    return this.vehicles.update(driverId, id, body);
  }

  @Put('vehicles/:id/documents/:type')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_FILE_BYTES, files: 1, fields: 0 } }))
  upload(
    @CurrentUser('id') driverId: string,
    @Param('id', { schema: idSchema }) id: string,
    @Param('type', { schema: vehicleDocSchema }) type: VehicleDocType,
    @UploadedFile() file: Express.Multer.File | undefined,
  ) {
    return this.vehicles.uploadDocument(driverId, id, type, file);
  }

  @Post('vehicles/:id/submit')
  @HttpCode(200)
  submit(@CurrentUser('id') driverId: string, @Param('id', { schema: idSchema }) id: string) {
    return this.vehicles.submit(driverId, id);
  }

  @Put('active-vehicle')
  setActive(@CurrentUser('id') driverId: string, @Body({ schema: activeSchema }) body: z.infer<typeof activeSchema>) {
    return this.vehicles.setActive(driverId, body.vehicleId);
  }
}

@Controller('admin/vehicles')
@Staff('ops')
export class AdminVehiclesController {
  constructor(private readonly vehicles: VehiclesService) {}

  @Get()
  list(@Query({ schema: listSchema }) query: z.infer<typeof listSchema>) {
    return this.vehicles.listForReview(query.status, query.page);
  }

  @Get(':id')
  review(@CurrentUser('id') staffId: string, @Ip() ip: string, @Param('id', { schema: idSchema }) id: string) {
    return this.vehicles.review({ id: staffId, ip }, id);
  }

  @Post(':id/approve')
  @HttpCode(200)
  approve(@CurrentUser('id') staffId: string, @Ip() ip: string, @Param('id', { schema: idSchema }) id: string) {
    return this.vehicles.approve({ id: staffId, ip }, id);
  }

  @Post(':id/reject')
  @HttpCode(200)
  reject(
    @CurrentUser('id') staffId: string,
    @Ip() ip: string,
    @Param('id', { schema: idSchema }) id: string,
    @Body({ schema: rejectSchema }) body: z.infer<typeof rejectSchema>,
  ) {
    return this.vehicles.reject({ id: staffId, ip }, id, body.reason, body.documents);
  }
}
