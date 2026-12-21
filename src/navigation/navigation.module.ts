import { Module } from '@nestjs/common';
import { Geocoder, Router } from './map-services.js';
import { AdminLandmarksController, NavigationController } from './navigation.controllers.js';
import { NavigationService } from './navigation.service.js';

@Module({
  controllers: [NavigationController, AdminLandmarksController],
  providers: [NavigationService, Router, Geocoder],
  exports: [NavigationService],
})
export class NavigationModule {}
