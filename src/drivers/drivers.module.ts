import { Module } from '@nestjs/common';
import { RealtimeModule } from '../realtime/realtime.gateway.js';
import { AdminVehiclesController, DriverVehiclesController, VehiclesService } from './vehicles.js';
import { DocumentStorage } from './document-storage.js';
import { AdminDriverApplicationsController, DriverApplicationController } from './driver-registration.controllers.js';
import { DriverRegistrationService } from './driver-registration.service.js';

@Module({
  imports: [RealtimeModule],
  controllers: [DriverApplicationController, AdminDriverApplicationsController, DriverVehiclesController, AdminVehiclesController],
  providers: [DriverRegistrationService, DocumentStorage, VehiclesService],
  exports: [DocumentStorage],
})
export class DriversModule {}
