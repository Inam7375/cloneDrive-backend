import { Module } from '@nestjs/common';
import { DocumentStorage } from './document-storage.js';
import { AdminDriverApplicationsController, DriverApplicationController } from './driver-registration.controllers.js';
import { DriverRegistrationService } from './driver-registration.service.js';

@Module({
  controllers: [DriverApplicationController, AdminDriverApplicationsController],
  providers: [DriverRegistrationService, DocumentStorage],
  exports: [DocumentStorage],
})
export class DriversModule {}
