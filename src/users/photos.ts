import {
  Controller,
  Delete,
  Get,
  HttpCode,
  Injectable,
  Module,
  NotFoundException,
  Param,
  Put,
  UnsupportedMediaTypeException,
  UploadedFile,
  UseInterceptors,
  BadRequestException,
} from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { InjectDrizzle } from '@nestjs/drizzle';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import { and, eq, inArray } from 'drizzle-orm';
import { stripImageMetadata } from '../common/image-meta.js';
import type { Database } from '../db/database.js';
import { driverDocuments, trips, users } from '../db/schema.js';
import { DocumentStorage, detectContentType } from '../drivers/document-storage.js';
import { DriversModule } from '../drivers/drivers.module.js';
import { idSchema } from '../rides/rides.schemas.js';

const MAX_PHOTO_BYTES = 2 * 1024 * 1024;
const ACTIVE = ['driver_assigned', 'driver_arrived', 'in_progress'] as const;
const key = (userId: string) => `users/${userId}/photo`;

/** Image bytes for the app; private (it carries the bearer token), never cached by proxies. */
const image = (body: Buffer, contentType: string) =>
  new Response(new Uint8Array(body), {
    headers: { 'content-type': contentType, 'cache-control': 'private, no-store' },
  });

/**
 * Profile photos are seen only by their owner (drivers never see riders' faces). Riders see their driver's
 * registration selfie instead: an admin checked it against the CNIC, so a driver can't show someone else's face.
 */
@Injectable()
export class PhotosService {
  constructor(
    @InjectDrizzle() private readonly db: Database,
    private readonly storage: DocumentStorage,
  ) {}

  async set(userId: string, file: Express.Multer.File | undefined) {
    if (!file) throw new BadRequestException('file is required');
    const contentType = detectContentType(file.buffer);
    if (contentType !== 'image/jpeg' && contentType !== 'image/png') {
      throw new UnsupportedMediaTypeException('Only JPEG or PNG photos are accepted');
    }
    await this.storage.put(key(userId), stripImageMetadata(file.buffer, contentType), contentType);
    const [row] = await this.db
      .update(users)
      .set({ photoAt: new Date() })
      .where(eq(users.id, userId))
      .returning({ photoAt: users.photoAt });
    return row;
  }

  async remove(userId: string) {
    await this.storage.remove(key(userId));
    await this.db.update(users).set({ photoAt: null }).where(eq(users.id, userId));
  }

  async own(userId: string) {
    const [me] = await this.db.select({ photoAt: users.photoAt }).from(users).where(eq(users.id, userId));
    if (!me?.photoAt) throw new NotFoundException('No profile photo');
    const body = await this.storage.get(key(userId));
    return image(body, detectContentType(body) ?? 'application/octet-stream');
  }

  /** Only the rider of an active trip, only while it lasts. */
  async driverOf(userId: string, tripId: string) {
    const [row] = await this.db
      .select({ storageKey: driverDocuments.storageKey, contentType: driverDocuments.contentType })
      .from(trips)
      .innerJoin(
        driverDocuments,
        and(eq(driverDocuments.userId, trips.driverId), eq(driverDocuments.type, 'selfie')),
      )
      .where(and(eq(trips.id, tripId), eq(trips.riderId, userId), inArray(trips.status, [...ACTIVE])));
    if (!row) throw new NotFoundException('No active trip of yours with this id');
    return image(await this.storage.get(row.storageKey), row.contentType);
  }
}

@Controller('me/profile/photo')
export class ProfilePhotoController {
  constructor(private readonly photos: PhotosService) {}

  @Get()
  get(@CurrentUser('id') userId: string) {
    return this.photos.own(userId);
  }

  @Put()
  @Throttle({ default: { limit: 10, ttl: 600_000 } })
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_PHOTO_BYTES, files: 1, fields: 0 } }))
  set(@CurrentUser('id') userId: string, @UploadedFile() file: Express.Multer.File | undefined) {
    return this.photos.set(userId, file);
  }

  @Delete()
  @HttpCode(204)
  remove(@CurrentUser('id') userId: string) {
    return this.photos.remove(userId);
  }
}

@Controller('trips')
export class DriverPhotoController {
  constructor(private readonly photos: PhotosService) {}

  @Get(':id/driver-photo')
  get(@CurrentUser('id') userId: string, @Param('id', { schema: idSchema }) id: string) {
    return this.photos.driverOf(userId, id);
  }
}

@Module({
  imports: [DriversModule],
  controllers: [ProfilePhotoController, DriverPhotoController],
  providers: [PhotosService],
})
export class PhotosModule {}
