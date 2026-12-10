import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Put,
} from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { z } from 'zod';
import { IntegrityService } from '../integrity/integrity.js';
import { RidesService } from './rides.service.js';
import {
  createRideSchema,
  idSchema,
  locationSchema,
  offerSchema,
  tripActionSchema,
  type CreateRide,
  type DriverLocation,
} from './rides.schemas.js';
import { TripsService } from './trips.service.js';

@Controller('rides')
export class RiderRidesController {
  constructor(private readonly rides: RidesService) {}

  @Post()
  create(
    @CurrentUser('id') riderId: string,
    @Body({ schema: createRideSchema }) body: CreateRide,
  ) {
    return this.rides.createRequest(riderId, body);
  }

  @Get(':id')
  get(
    @CurrentUser('id') riderId: string,
    @Param('id', { schema: idSchema }) id: string,
  ) {
    return this.rides.getRequest(riderId, id);
  }

  @Post(':id/offers/:offerId/accept')
  @HttpCode(200)
  accept(
    @CurrentUser('id') riderId: string,
    @Param('id', { schema: idSchema }) id: string,
    @Param('offerId', { schema: idSchema }) offerId: string,
  ) {
    return this.rides.acceptOffer(riderId, id, offerId);
  }

  @Post(':id/cancel')
  @HttpCode(200)
  cancel(
    @CurrentUser('id') riderId: string,
    @Param('id', { schema: idSchema }) id: string,
  ) {
    return this.rides.cancelRequest(riderId, id);
  }
}

@Controller('driver')
export class DriverRidesController {
  constructor(
    private readonly rides: RidesService,
    private readonly integrity: IntegrityService,
  ) {}

  /** For the Play Integrity token sent with the next offline → online location. */
  @Get('integrity-nonce')
  integrityNonce(@CurrentUser('id') driverId: string) {
    return { nonce: this.integrity.nonce(`online:${driverId}`) };
  }

  /** Send every few seconds while online; `online: false` stops matching. */
  @Put('location')
  location(
    @CurrentUser('id') driverId: string,
    @Body({ schema: locationSchema }) body: DriverLocation,
  ) {
    return this.rides.updateLocation(driverId, body);
  }

  @Get('ride-requests')
  nearby(@CurrentUser('id') driverId: string) {
    return this.rides.nearbyRequests(driverId);
  }

  @Post('ride-requests/:id/offers')
  @HttpCode(200)
  offer(
    @CurrentUser('id') driverId: string,
    @Param('id', { schema: idSchema }) id: string,
    @Body({ schema: offerSchema }) body: z.infer<typeof offerSchema>,
  ) {
    return this.rides.makeOffer(driverId, id, body.amount);
  }
}

@Controller('trips')
export class TripsController {
  constructor(private readonly trips: TripsService) {}

  @Get('current')
  async current(@CurrentUser('id') userId: string) {
    return { trip: await this.trips.current(userId) };
  }

  /** arrive | start | complete (driver), cancel (either, before start), confirm (rider, after complete). */
  @Post(':id/:action')
  @HttpCode(200)
  act(
    @CurrentUser('id') userId: string,
    @Param('id', { schema: idSchema }) id: string,
    @Param('action', { schema: tripActionSchema })
    action: z.infer<typeof tripActionSchema>,
  ) {
    return this.trips.act(userId, id, action);
  }
}
