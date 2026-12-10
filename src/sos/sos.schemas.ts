import { z } from 'zod';
import { pkMobile } from '../auth/auth.controllers.js';
import { SOS_OUTCOMES, SOS_STATUSES } from '../db/schema.js';

export const contactsSchema = z
  .array(z.strictObject({ name: z.string().trim().min(1).max(60), phone: pkMobile }))
  .max(3)
  .refine((list) => new Set(list.map((c) => c.phone)).size === list.length, 'each phone only once');
export type Contact = z.infer<typeof contactsSchema>[number];

// Not limited to the service area: in an emergency the car may already be outside it.
export const pointSchema = z.strictObject({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) });
export type Point = z.infer<typeof pointSchema>;

export const triggerSchema = z.strictObject({ tripId: z.uuid(), ...pointSchema.shape });

export const recordingSchema = z.strictObject({
  contentType: z.enum(['video/mp4', 'video/webm', 'audio/mp4', 'audio/webm', 'audio/aac']),
  sizeBytes: z.int().min(1).max(200 * 1024 * 1024),
});
export type RecordingUpload = z.infer<typeof recordingSchema>;

export const listSchema = z.strictObject({
  status: z.enum(SOS_STATUSES).default('open'),
  page: z.coerce.number().int().min(1).max(1000).default(1),
});

export const closeSchema = z.strictObject({ outcome: z.enum(SOS_OUTCOMES), notes: z.string().trim().min(5).max(2000) });

export const trackTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
