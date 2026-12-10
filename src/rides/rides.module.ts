import { Module } from '@nestjs/common';
import { FeesModule } from '../fees/fees.module.js';
import { RealtimeModule } from '../realtime/realtime.gateway.js';
import {
  DriverRidesController,
  RiderRidesController,
  TripsController,
} from './rides.controllers.js';
import { RidesService } from './rides.service.js';
import { TripsService } from './trips.service.js';

@Module({
  imports: [RealtimeModule, FeesModule],
  controllers: [RiderRidesController, DriverRidesController, TripsController],
  providers: [RidesService, TripsService],
})
export class RidesModule {}
