import { z } from 'zod';
import { APPLICATION_STATUSES, DOCUMENT_TYPES, VEHICLE_TYPES } from '../db/schema.js';

const name = (max: number) => z.string().trim().min(1).max(max);

export const applicationDetailsSchema = z.strictObject({
  vehicleType: z.enum(VEHICLE_TYPES),
  fullName: z.string().trim().min(3).max(100),
  gender: z.enum(['male', 'female']),
  // Accepts 12345-1234567-1 or 13 digits; stored as digits only.
  cnic: z
    .string()
    .regex(/^\d{5}-?\d{7}-?\d$/, 'must be a 13-digit CNIC')
    .transform((v) => v.replaceAll('-', '')),
  licenseNumber: name(30),
  vehiclePlate: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9 -]{2,15}$/, 'invalid plate'),
  vehicleMake: name(40),
  vehicleModel: name(40),
  vehicleColor: name(30),
  vehicleYear: z.int().min(1980).max(new Date().getFullYear() + 1),
  recordingConsent: z.literal(true, 'emergency recording consent is required to drive'),
});
export type ApplicationDetails = z.infer<typeof applicationDetailsSchema>;

export const documentTypeSchema = z.enum(DOCUMENT_TYPES);

export const listApplicationsSchema = z.strictObject({
  status: z.enum(APPLICATION_STATUSES).default('submitted'),
  page: z.coerce.number().int().min(1).max(1000).default(1),
  search: z.string().trim().min(2).max(60).optional(), // name, phone or plate
});

export const holdSchema = z.strictObject({ note: z.string().trim().min(5).max(500) });

export const rejectSchema = z.strictObject({
  reason: z.string().trim().min(5).max(500),
  // The documents the driver must upload again (the design's "Re-upload required"); optional.
  documents: z
    .array(z.enum(DOCUMENT_TYPES))
    .max(DOCUMENT_TYPES.length)
    .refine((d) => new Set(d).size === d.length, 'each document only once')
    .optional(),
});

export const userIdSchema = z.uuid();
