import { z } from 'zod';
import { VEHICLE_TYPES } from '../db/schema.js';
import { SERVICE_AREA } from './geo.js';

const outside = 'is outside the service area (Islamabad, Rawalpindi, and Peshawar)';
const place = z.strictObject({
  lat: z
    .number()
    .min(SERVICE_AREA.minLat, outside)
    .max(SERVICE_AREA.maxLat, outside),
  lng: z
    .number()
    .min(SERVICE_AREA.minLng, outside)
    .max(SERVICE_AREA.maxLng, outside),
  address: z.string().trim().min(3).max(200),
});
const fare = z.int().min(50).max(50_000); // whole PKR

export const createRideSchema = z.strictObject({
  vehicleType: z.enum(VEHICLE_TYPES),
  womenOnly: z.boolean().default(false),
  autoMatch: z.boolean().default(false),
  pickup: place,
  dropoff: place,
  offeredFare: fare,
});
export type CreateRide = z.infer<typeof createRideSchema>;

export const locationSchema = z.strictObject({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  online: z.boolean(),
  // Android's per-fix flag: a mock-location app supplied this position. A client that lies here is a modified app,
  // which Play Integrity catches when going online.
  mocked: z.boolean().default(false),
  // Needed only when going from offline to online (see RidesService.updateLocation).
  integrityToken: z.string().min(1).max(10_000).optional(),
});
export type DriverLocation = z.infer<typeof locationSchema>;

export const offerSchema = z.strictObject({ amount: fare });
export const counterSchema = z.strictObject({ amount: fare });
export const counterReplySchema = z.strictObject({ accept: z.boolean() });
export const fareSchema = z.strictObject({ offeredFare: fare });

export const TRIP_ACTIONS = [
  'arrive',
  'start',
  'complete',
  'cancel',
  'no_show',
  'confirm',
] as const;
export const tripActionSchema = z.enum(TRIP_ACTIONS);

export const idSchema = z.uuid();

// Both optional: an empty body (older apps) still cancels, with no reason saved.
const cancelNote = z.string().trim().max(300).optional();
export const cancelRequestSchema = z
  .strictObject({ reason: z.enum(['plans_changed', 'fare_wrong', 'other']).optional(), note: cancelNote })
  .default({});
export const cancelTripSchema = z
  .strictObject({
    // Rider: plans_changed, wrong_pickup, long_wait, other. Driver: vehicle_problem, cant_do_ride, other.
    reason: z.enum(['plans_changed', 'wrong_pickup', 'long_wait', 'vehicle_problem', 'cant_do_ride', 'other']).optional(),
    note: cancelNote,
  })
  .default({});
export type CancelTrip = z.infer<typeof cancelTripSchema>;

export const historySchema = z.strictObject({
  as: z.enum(['rider', 'driver']), // the app's mode: trips taken, or trips driven
  page: z.coerce.number().int().min(1).max(1000).default(1),
});
export type HistoryQuery = z.infer<typeof historySchema>;
