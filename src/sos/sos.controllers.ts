import { Body, Controller, Get, HttpCode, Ip, type MessageEvent, Param, Post, Put, Query, Sse } from '@nestjs/common';
import { CurrentSession, CurrentUser, Public, type SessionRecord } from '@nestjs/authentication';
import type { Observable } from 'rxjs';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import { Staff } from '../auth/auth.js';
import {
  closeSchema,
  contactsSchema,
  listSchema,
  pointSchema,
  recordingSchema,
  trackTokenSchema,
  triggerSchema,
  type Contact,
  type Point,
  type RecordingUpload,
} from './sos.schemas.js';
import { SosService } from './sos.service.js';

const id = { schema: z.uuid() };

@Controller('me/trusted-contacts')
export class TrustedContactsController {
  constructor(private readonly sos: SosService) {}

  @Get()
  list(@CurrentUser('id') userId: string) {
    return this.sos.contacts(userId);
  }

  @Put()
  set(@CurrentUser('id') userId: string, @Body({ schema: z.strictObject({ contacts: contactsSchema }) }) body: { contacts: Contact[] }) {
    return this.sos.setContacts(userId, body.contacts);
  }
}

@Controller('sos')
export class SosController {
  constructor(private readonly sos: SosService) {}

  @Post()
  trigger(@CurrentUser('id') userId: string, @Body({ schema: triggerSchema }) body: z.infer<typeof triggerSchema>) {
    const { tripId, ...at } = body;
    return this.sos.trigger(userId, tripId, at);
  }

  @Post(':id/location')
  @HttpCode(200)
  location(@CurrentUser('id') userId: string, @Param('id', id) incidentId: string, @Body({ schema: pointSchema }) at: Point) {
    return this.sos.addLocation(userId, incidentId, at);
  }

  @Post(':id/safe')
  @HttpCode(200)
  safe(@CurrentUser('id') userId: string, @Param('id', id) incidentId: string) {
    return this.sos.markSafe(userId, incidentId);
  }

  @Post(':id/stream-token')
  @HttpCode(200)
  streamToken(@CurrentUser('id') userId: string, @Param('id', id) incidentId: string) {
    return this.sos.streamToken(userId, incidentId);
  }

  @Post(':id/recordings')
  recording(@CurrentUser('id') userId: string, @Param('id', id) incidentId: string, @Body({ schema: recordingSchema }) file: RecordingUpload) {
    return this.sos.recordingUpload(userId, incidentId, file);
  }
}

/** For trusted contacts' tracking page. The 256-bit token in the SMS link is the only key; it dies when the incident closes. */
@Public()
@Controller('track')
export class TrackController {
  constructor(private readonly sos: SosService) {}

  @Get(':token')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  track(@Param('token', { schema: trackTokenSchema }) token: string) {
    return this.sos.track(token);
  }
}

@Controller('admin/sos')
@Staff('safety')
export class AdminSosController {
  constructor(private readonly sos: SosService) {}

  @Get()
  list(@Query({ schema: listSchema }) query: z.infer<typeof listSchema>) {
    return this.sos.list(query.status, query.page);
  }

  /** Live SOS events (opened, location, accepted, closed, stream_lost) for the dashboard. Declared before ':id'. */
  @Sse('events')
  events(@CurrentSession() session: SessionRecord): Observable<MessageEvent> {
    return this.sos.staffStream(session);
  }

  @Get(':id')
  detail(@CurrentUser('id') staffId: string, @Ip() ip: string, @Param('id', id) incidentId: string) {
    return this.sos.detail({ id: staffId, ip }, incidentId);
  }

  @Get(':id/live')
  live(@CurrentUser('id') staffId: string, @Ip() ip: string, @Param('id', id) incidentId: string) {
    return this.sos.live({ id: staffId, ip }, incidentId);
  }

  @Post(':id/accept')
  @HttpCode(200)
  accept(@CurrentUser('id') staffId: string, @Ip() ip: string, @Param('id', id) incidentId: string) {
    return this.sos.accept({ id: staffId, ip }, incidentId);
  }

  @Post(':id/watch-token')
  @HttpCode(200)
  watch(@CurrentUser('id') staffId: string, @Ip() ip: string, @Param('id', id) incidentId: string) {
    return this.sos.watchToken({ id: staffId, ip }, incidentId);
  }

  @Get(':id/recordings/:recordingId/url')
  recordingUrl(
    @CurrentUser('id') staffId: string,
    @Ip() ip: string,
    @Param('id', id) incidentId: string,
    @Param('recordingId', id) recordingId: string,
  ) {
    return this.sos.recordingUrl({ id: staffId, ip }, incidentId, recordingId);
  }

  @Post(':id/close')
  @HttpCode(200)
  close(
    @CurrentUser('id') staffId: string,
    @Ip() ip: string,
    @Param('id', id) incidentId: string,
    @Body({ schema: closeSchema }) body: z.infer<typeof closeSchema>,
  ) {
    return this.sos.close({ id: staffId, ip }, incidentId, body.outcome, body.notes);
  }
}
