import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import { IntegrityService } from '../integrity/integrity.js';
import { RankingService } from './ranking.js';
import { RidesService } from './rides.service.js';
import {
  cancelRequestSchema,
  cancelTripSchema,
  counterReplySchema,
  counterSchema,
  type CancelTrip,
  createRideSchema,
  fareSchema,
  historySchema,
  type HistoryQuery,
  idSchema,
  locationSchema,
  offerSchema,
  tripActionSchema,
  type CreateRide,
  type DriverLocation,
} from './rides.schemas.js';
import { CommsService, messageSchema } from './comms.service.js';
import { ShareService } from './share.service.js';
import { RatingsService, ratingSchema, reportSchema } from './ratings.service.js';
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

  /** The open request after an app restart; 404 when there is none. Declared before :id. */
  @Get('current')
  current(@CurrentUser('id') riderId: string) {
    return this.rides.currentRequest(riderId);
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

  /** One counter to this driver's ask, between the rider's fare and the ask; the driver accepts or declines. */
  @Post(':id/offers/:offerId/counter')
  @HttpCode(200)
  counter(
    @CurrentUser('id') riderId: string,
    @Param('id', { schema: idSchema }) id: string,
    @Param('offerId', { schema: idSchema }) offerId: string,
    @Body({ schema: counterSchema }) body: z.infer<typeof counterSchema>,
  ) {
    return this.rides.counterOffer(riderId, id, offerId, body.amount);
  }

  @Post(':id/offers/:offerId/decline')
  @HttpCode(200)
  decline(
    @CurrentUser('id') riderId: string,
    @Param('id', { schema: idSchema }) id: string,
    @Param('offerId', { schema: idSchema }) offerId: string,
  ) {
    return this.rides.declineOffer(riderId, id, offerId);
  }

  @Put(':id/fare')
  setFare(
    @CurrentUser('id') riderId: string,
    @Param('id', { schema: idSchema }) id: string,
    @Body({ schema: fareSchema }) body: z.infer<typeof fareSchema>,
  ) {
    return this.rides.setFare(riderId, id, body.offeredFare);
  }

  @Post(':id/cancel')
  @HttpCode(200)
  cancel(
    @CurrentUser('id') riderId: string,
    @Param('id', { schema: idSchema }) id: string,
    @Body({ schema: cancelRequestSchema }) body: z.infer<typeof cancelRequestSchema>,
  ) {
    return this.rides.cancelRequest(riderId, id, body);
  }
}

@Controller('driver')
export class DriverRidesController {
  constructor(
    private readonly rides: RidesService,
    private readonly integrity: IntegrityService,
    private readonly ranking: RankingService,
  ) {}

  /** The Ranking screen: tier, Behaviour Score, cancel %, rides, cap streak. */
  @Get('ranking')
  rank(@CurrentUser('id') driverId: string) {
    return this.ranking.of(driverId);
  }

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

  @Post('ride-requests/:id/ignore')
  @HttpCode(204)
  ignore(@CurrentUser('id') driverId: string, @Param('id', { schema: idSchema }) id: string) {
    return this.rides.ignoreRequest(driverId, id);
  }

  /** The driver's answer to the rider's counter: accepting starts the trip at the counter price. */
  @Post('ride-requests/:id/counter')
  @HttpCode(200)
  answerCounter(
    @CurrentUser('id') driverId: string,
    @Param('id', { schema: idSchema }) id: string,
    @Body({ schema: counterReplySchema }) body: z.infer<typeof counterReplySchema>,
  ) {
    return this.rides.answerCounter(driverId, id, body.accept);
  }
}

/** The caller's own reputation: as a rider (Behaviour Score, cancel %) and, for drivers, as a driver. */
@Controller('me/rating')
export class MyRatingController {
  constructor(private readonly ratings: RatingsService) {}

  @Get()
  async mine(@CurrentUser('id') userId: string) {
    const [asRider, asDriver] = await Promise.all([this.ratings.ofRiders([userId]), this.ratings.of([userId])]);
    return { asRider: asRider.get(userId), asDriver: asDriver.get(userId) };
  }
}

@Controller('trips')
export class TripsController {
  constructor(
    private readonly trips: TripsService,
    private readonly ratings: RatingsService,
    private readonly comms: CommsService,
    private readonly share: ShareService,
  ) {}

  @Get('current')
  async current(@CurrentUser('id') userId: string) {
    return { trip: await this.trips.current(userId) };
  }

  @Get('history')
  history(
    @CurrentUser('id') userId: string,
    @Query({ schema: historySchema }) query: HistoryQuery,
  ) {
    return this.trips.history(userId, query);
  }

  /** "Rate your ride" pop-ups waiting for the rider. Declared before ':id'. */
  @Get('pending-ratings')
  pendingRatings(@CurrentUser('id') userId: string) {
    return this.trips.pendingRatings(userId);
  }

  /** One past or current trip of the caller's (Trip details). Declared after current and history. */
  @Get(':id')
  one(@CurrentUser('id') userId: string, @Param('id', { schema: idSchema }) id: string) {
    return this.trips.one(userId, id);
  }

  @Get(':id/messages')
  messages(@CurrentUser('id') userId: string, @Param('id', { schema: idSchema }) id: string) {
    return this.comms.messages(userId, id);
  }

  // Declared before ':id/:action' so these paths aren't taken for trip actions.
  @Post(':id/messages')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  send(
    @CurrentUser('id') userId: string,
    @Param('id', { schema: idSchema }) id: string,
    @Body({ schema: messageSchema }) body: z.infer<typeof messageSchema>,
  ) {
    return this.comms.send(userId, id, body.text);
  }

  @Post(':id/call')
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 600_000 } })
  call(@CurrentUser('id') userId: string, @Param('id', { schema: idSchema }) id: string) {
    return this.comms.call(userId, id);
  }

  /** A live tracking link to send to family (stops working when the trip ends). */
  @Post(':id/share')
  @Throttle({ default: { limit: 10, ttl: 600_000 } })
  shareTrip(@CurrentUser('id') userId: string, @Param('id', { schema: idSchema }) id: string) {
    return this.share.create(userId, id);
  }

  @Post(':id/call/end')
  @HttpCode(200)
  endCall(@CurrentUser('id') userId: string, @Param('id', { schema: idSchema }) id: string) {
    return this.comms.endCall(userId, id);
  }

  // Declared before ':id/:action' so these paths aren't taken for trip actions.
  @Post(':id/rating')
  @HttpCode(200)
  rate(
    @CurrentUser('id') userId: string,
    @Param('id', { schema: idSchema }) id: string,
    @Body({ schema: ratingSchema }) body: z.infer<typeof ratingSchema>,
  ) {
    return this.ratings.rate(userId, id, body);
  }

  /** "Skip" on the pop-up: it won't show again for this trip. */
  @Post(':id/rating/skip')
  @HttpCode(204)
  skipRating(@CurrentUser('id') userId: string, @Param('id', { schema: idSchema }) id: string) {
    return this.ratings.skip(userId, id);
  }

  @Post(':id/report')
  report(
    @CurrentUser('id') userId: string,
    @Param('id', { schema: idSchema }) id: string,
    @Body({ schema: reportSchema }) body: z.infer<typeof reportSchema>,
  ) {
    return this.ratings.report(userId, id, body);
  }

  /** Either side, before the ride starts, with an optional reason and note. */
  @Post(':id/cancel')
  @HttpCode(200)
  cancelTrip(
    @CurrentUser('id') userId: string,
    @Param('id', { schema: idSchema }) id: string,
    @Body({ schema: cancelTripSchema }) body: CancelTrip,
  ) {
    return this.trips.act(userId, id, 'cancel', body);
  }

  /** arrive | start | complete | no_show (driver), confirm (rider, after complete). */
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
