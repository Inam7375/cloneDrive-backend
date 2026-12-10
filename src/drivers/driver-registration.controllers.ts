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
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { CurrentUser } from '@nestjs/authentication';
import { Throttle } from '@nestjs/throttler';
import type { z } from 'zod';
import { StaffGuard } from '../auth/auth.js';
import { DriverRegistrationService } from './driver-registration.service.js';
import {
  applicationDetailsSchema,
  documentTypeSchema,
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
@UseGuards(StaffGuard)
export class AdminDriverApplicationsController {
  constructor(private readonly registration: DriverRegistrationService) {}

  @Get()
  list(@Query({ schema: listApplicationsSchema }) query: z.infer<typeof listApplicationsSchema>) {
    return this.registration.list(query.status, query.page);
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

  @Post(':userId/reject')
  @HttpCode(200)
  reject(
    @CurrentUser('id') staffId: string,
    @Ip() ip: string,
    @Param('userId', { schema: userIdSchema }) userId: string,
    @Body({ schema: rejectSchema }) body: z.infer<typeof rejectSchema>,
  ) {
    return this.registration.reject({ id: staffId, ip }, userId, body.reason);
  }
}
