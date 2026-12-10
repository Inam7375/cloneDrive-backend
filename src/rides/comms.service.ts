import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, desc, eq, inArray, or } from 'drizzle-orm';
import { z } from 'zod';
import { FieldCipher } from '../common/field-cipher.js';
import type { Database } from '../db/database.js';
import { tripMessages, trips } from '../db/schema.js';
import { RealtimeGateway } from '../realtime/realtime.gateway.js';
import { LiveKit } from '../sos/livekit.js';

const ACTIVE = ['driver_assigned', 'driver_arrived', 'in_progress'] as const;
const HISTORY = 100; // messages returned, newest kept

export const messageSchema = z.strictObject({ text: z.string().trim().min(1).max(500) });

type Side = 'rider' | 'driver';

/**
 * Rider-driver chat and voice calls, only between the two people on a trip. Neither side ever gets the other's phone
 * number: calls go through our LiveKit (room per trip, microphone only), chat through this API.
 */
@Injectable()
export class CommsService {
  constructor(
    @InjectDrizzle() private readonly db: Database,
    private readonly cipher: FieldCipher,
    private readonly realtime: RealtimeGateway,
    private readonly liveKit: LiveKit,
  ) {}

  /** The caller's side of the trip and the other person. Active trips only, unless [anyStatus]. */
  private async side(userId: string, tripId: string, anyStatus = false) {
    const [trip] = await this.db
      .select({ riderId: trips.riderId, driverId: trips.driverId })
      .from(trips)
      .where(
        and(
          eq(trips.id, tripId),
          or(eq(trips.riderId, userId), eq(trips.driverId, userId)),
          anyStatus ? undefined : inArray(trips.status, [...ACTIVE]),
        ),
      );
    if (!trip) throw new NotFoundException(anyStatus ? undefined : 'No active trip of yours with this id');
    const me: Side = trip.riderId === userId ? 'rider' : 'driver';
    return { me, other: me === 'rider' ? trip.driverId : trip.riderId };
  }

  /** The last 100 messages, oldest first. Readable after the trip too (for a report). */
  async messages(userId: string, tripId: string) {
    await this.side(userId, tripId, true);
    const rows = await this.db
      .select()
      .from(tripMessages)
      .where(eq(tripMessages.tripId, tripId))
      .orderBy(desc(tripMessages.id))
      .limit(HISTORY);
    return rows.reverse().map((r) => this.view(r, userId));
  }

  /** Only during the trip. The other side gets it live and as a push (without the text on the lock screen). */
  async send(userId: string, tripId: string, text: string) {
    const { me, other } = await this.side(userId, tripId);
    const [row] = await this.db
      .insert(tripMessages)
      .values({ tripId, senderId: userId, sealed: this.cipher.encrypt(text) })
      .returning();
    const message = this.view(row, userId);
    this.realtime.notify([other], 'chat.message', { ...message, mine: false, from: me, tripId });
    return message;
  }

  /** Start or join the trip's call. The other side is rung (live + push); joining an open call is the same request. */
  async call(userId: string, tripId: string) {
    const { me, other } = await this.side(userId, tripId);
    if (!this.liveKit.url) throw new ConflictException('Calls are not available right now');
    const room = `call-${tripId}`;
    // Identity is the side, not the user id: the other phone learns nothing about the account.
    const token = await this.liveKit.token(room, me, 'call');
    this.realtime.notify([other], 'call.incoming', { tripId, from: me });
    return { url: this.liveKit.url, room, token };
  }

  async endCall(userId: string, tripId: string) {
    const { me, other } = await this.side(userId, tripId, true); // hanging up just after the trip ended is fine
    this.realtime.notify([other], 'call.ended', { tripId, from: me });
    return { ended: true };
  }

  private view(r: typeof tripMessages.$inferSelect, userId: string) {
    return { id: r.id, text: this.cipher.decrypt(r.sealed), mine: r.senderId === userId, at: r.createdAt };
  }
}
