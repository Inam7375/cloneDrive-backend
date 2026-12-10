import { Body, Controller, Delete, Get, HttpCode, Ip, Param, Post, Query, UseGuards } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { z } from 'zod';
import { StaffGuard } from '../auth/auth.js';
import { VEHICLE_TYPES } from '../db/schema.js';
import { SERVICE_AREA } from '../rides/geo.js';
import { NavigationService } from './navigation.service.js';

// Our Valhalla/Photon only serve our region: refuse to be anyone's free country-wide routing API.
const PAD = 0.25; // ~25 km, so a driver just outside the city can still route in
const outside = 'is outside the service area';
const point = (pad: number) =>
  z.strictObject({
    lat: z.number().min(SERVICE_AREA.minLat - pad, outside).max(SERVICE_AREA.maxLat + pad, outside),
    lng: z.number().min(SERVICE_AREA.minLng - pad, outside).max(SERVICE_AREA.maxLng + pad, outside),
  });
const coord = z.coerce.number();

const routeSchema = z.strictObject({ from: point(PAD), to: point(PAD), vehicleType: z.enum(VEHICLE_TYPES) });
const estimateSchema = z.strictObject({ pickup: point(0), dropoff: point(0), vehicleType: z.enum(VEHICLE_TYPES) });
const padded = point(PAD).shape;
const searchSchema = z
  .strictObject({ q: z.string().trim().min(2).max(100), lat: z.coerce.number().pipe(padded.lat).optional(), lng: z.coerce.number().pipe(padded.lng).optional() })
  .transform(({ q, lat, lng }) => ({ q, near: lat !== undefined && lng !== undefined ? { lat, lng } : undefined }));
const reverseSchema = z.strictObject({ lat: coord, lng: coord }).pipe(point(PAD));
const landmarkSchema = z.strictObject({ name: z.string().trim().min(2).max(120), ...point(0).shape });

@Controller()
export class NavigationController {
  constructor(private readonly nav: NavigationService) {}

  @Post('routes')
  @HttpCode(200)
  route(@Body({ schema: routeSchema }) body: z.infer<typeof routeSchema>) {
    return this.nav.route(body.from, body.to, body.vehicleType);
  }

  @Post('fares/estimate')
  @HttpCode(200)
  estimate(@Body({ schema: estimateSchema }) body: z.infer<typeof estimateSchema>) {
    return this.nav.estimate(body.pickup, body.dropoff, body.vehicleType);
  }

  @Get('places/search')
  search(@Query({ schema: searchSchema }) query: z.infer<typeof searchSchema>) {
    return this.nav.search(query.q, query.near);
  }

  @Get('places/reverse')
  reverse(@Query({ schema: reverseSchema }) at: z.infer<typeof reverseSchema>) {
    return this.nav.reverse(at);
  }
}

@Controller('admin/landmarks')
@UseGuards(StaffGuard)
export class AdminLandmarksController {
  constructor(private readonly nav: NavigationService) {}

  @Get()
  list(@Query({ schema: z.strictObject({ page: z.coerce.number().int().min(1).max(1000).default(1) }) }) query: { page: number }) {
    return this.nav.listLandmarks(query.page);
  }

  @Post()
  add(@CurrentUser('id') staffId: string, @Ip() ip: string, @Body({ schema: landmarkSchema }) body: z.infer<typeof landmarkSchema>) {
    return this.nav.addLandmark({ id: staffId, ip }, body);
  }

  @Delete(':id')
  remove(@CurrentUser('id') staffId: string, @Ip() ip: string, @Param('id', { schema: z.uuid() }) id: string) {
    return this.nav.removeLandmark({ id: staffId, ip }, id);
  }
}
