import { Module } from '@nestjs/common';
import { FeesModule } from '../fees/fees.module.js';
import { NavigationModule } from '../navigation/navigation.module.js';
import { RealtimeModule } from '../realtime/realtime.gateway.js';
import {
  DriverRidesController,
  MyRatingController,
  RiderRidesController,
  TripsController,
} from './rides.controllers.js';
import { liveKitProvider } from '../sos/livekit.js';
import { CommsService } from './comms.service.js';
import { ShareService } from './share.service.js';
import { RankingService } from './ranking.js';
import { RatingsService } from './ratings.service.js';
import { RidesService } from './rides.service.js';
import { TripsService } from './trips.service.js';

@Module({
  imports: [RealtimeModule, FeesModule, NavigationModule],
  controllers: [RiderRidesController, DriverRidesController, TripsController, MyRatingController],
  providers: [RidesService, TripsService, RatingsService, RankingService, CommsService, ShareService, liveKitProvider],
})
export class RidesModule {}
