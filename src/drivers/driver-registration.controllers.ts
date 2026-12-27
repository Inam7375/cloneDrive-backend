import {
  Body,
  Controller,
  Get,
  HttpCode,
  Ip,
  Param,
  Post,
  Put,
  Query,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { CurrentUser } from '@nestjs/authentication';
import { Throttle } from '@nestjs/throttler';
import type { z } from 'zod';
import { Staff } from '../auth/auth.js';
import { DriverRegistrationService } from './driver-registration.service.js';
import {
  applicationDetailsSchema,
  documentTypeSchema,
  holdSchema,
  listApplicationsSchema,
  rejectSchema,
  userIdSchema,
  type ApplicationDetails,
} from './driver-registration.schemas.js';

const MAX_FILE_BYTES = 5 * 1024 * 1024;

/** The signed-in user's own driver application. Every query is scoped to the token's user id. */
@Controller('driver/application')
export class DriverApplicationController {
  constructor(private readonly registration: DriverRegistrationService) {}

  @Get()
  get(@CurrentUser('id') userId: string) {
    return this.registration.get(userId);
  }

  @Put()
  save(@CurrentUser('id') userId: string, @Body({ schema: applicationDetailsSchema }) body: ApplicationDetails) {
    return this.registration.saveDetails(userId, body);
  }

  @Put('documents/:type')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_FILE_BYTES, files: 1, fields: 0 } }))
  upload(
    @CurrentUser('id') userId: string,
    @Param('type', { schema: documentTypeSchema }) type: z.infer<typeof documentTypeSchema>,
    @UploadedFile() file: Express.Multer.File | undefined,
  ) {
    return this.registration.uploadDocument(userId, type, file);
  }

  @Post('submit')
  @HttpCode(200)
  submit(@CurrentUser('id') userId: string) {
    return this.registration.submit(userId);
  }
}

@Controller('admin/driver-applications')
@Staff('ops')
export class AdminDriverApplicationsController {
  constructor(private readonly registration: DriverRegistrationService) {}

  @Get()
  list(@Query({ schema: listApplicationsSchema }) query: z.infer<typeof listApplicationsSchema>) {
    return this.registration.list(query.status, query.page, query.search);
  }

  /** Per-status totals for the queue tabs. Declared before ':userId'. */
  @Get('counts')
  counts() {
    return this.registration.counts();
  }

  @Get(':userId')
  review(@CurrentUser('id') staffId: string, @Ip() ip: string, @Param('userId', { schema: userIdSchema }) userId: string) {
    return this.registration.review({ id: staffId, ip }, userId);
  }

  @Post(':userId/approve')
  @HttpCode(200)
  approve(@CurrentUser('id') staffId: string, @Ip() ip: string, @Param('userId', { schema: userIdSchema }) userId: string) {
    return this.registration.approve({ id: staffId, ip }, userId);
  }

  @Post(':userId/hold')
  @HttpCode(200)
  hold(
    @CurrentUser('id') staffId: string,
    @Ip() ip: string,
    @Param('userId', { schema: userIdSchema }) userId: string,
    @Body({ schema: holdSchema }) body: z.infer<typeof holdSchema>,
  ) {
    return this.registration.hold({ id: staffId, ip }, userId, body.note);
  }

  @Post(':userId/resume')
  @HttpCode(200)
  resume(@CurrentUser('id') staffId: string, @Ip() ip: string, @Param('userId', { schema: userIdSchema }) userId: string) {
    return this.registration.resume({ id: staffId, ip }, userId);
  }

  /** Replace one document for the driver while under review. Audit-logged. */
  @Put(':userId/documents/:type')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_FILE_BYTES, files: 1, fields: 0 } }))
  replaceDocument(
    @CurrentUser('id') staffId: string,
    @Ip() ip: string,
    @Param('userId', { schema: userIdSchema }) userId: string,
    @Param('type', { schema: documentTypeSchema }) type: z.infer<typeof documentTypeSchema>,
    @UploadedFile() file: Express.Multer.File | undefined,
  ) {
    return this.registration.staffUpload({ id: staffId, ip }, userId, type, file);
  }

  @Post(':userId/reject')
  @HttpCode(200)
  reject(
    @CurrentUser('id') staffId: string,
    @Ip() ip: string,
    @Param('userId', { schema: userIdSchema }) userId: string,
    @Body({ schema: rejectSchema }) body: z.infer<typeof rejectSchema>,
  ) {
    return this.registration.reject({ id: staffId, ip }, userId, body.reason, body.documents);
  }
}
