import { Body, Controller, Delete, Global, HttpCode, Injectable, Logger, Module, Put } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, desc, eq, inArray, notInArray } from 'drizzle-orm';
import { z } from 'zod';
import { GoogleAuth, parseServiceAccount, type ServiceAccount } from '../common/google-auth.js';
import { CONFIG, type Config } from '../config.js';
import type { Database } from '../db/database.js';
import { pushTokens } from '../db/schema.js';

export type PushMessage = {
  title: string;
  body: string;
  event: string;
  ttlSeconds?: number;
  /** Android notification channel the app creates (MainActivity.kt); unset = FCM's default channel. */
  channel?: 'ride_requests';
};

export abstract class PushSender {
  /** 'stale' = the token is dead (app uninstalled, signed out): forget it. Throws when FCM can't be reached. */
  abstract send(token: string, message: PushMessage): Promise<'sent' | 'stale'>;
}

/** FCM HTTP v1 (https://firebase.google.com/docs/cloud-messaging/send/v1-api), as the Firebase project's service account. */
export class FcmPushSender extends PushSender {
  private readonly auth: GoogleAuth;

  constructor(
    private readonly account: ServiceAccount & { project_id: string },
    private readonly http: typeof fetch = fetch,
  ) {
    super();
    this.auth = new GoogleAuth(account, 'https://www.googleapis.com/auth/firebase.messaging', http);
  }

  async send(token: string, { title, body, event, ttlSeconds, channel }: PushMessage) {
    const res = await this.http(`https://fcm.googleapis.com/v1/projects/${this.account.project_id}/messages:send`, {
      method: 'POST',
      headers: { authorization: `Bearer ${await this.auth.accessToken()}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        message: {
          fid: token, // the app sends its Firebase Installation ID; `token` is deprecated
          notification: { title, body },
          data: { event },
          android: {
            priority: 'high',
            ...(ttlSeconds && { ttl: `${ttlSeconds}s` }),
            ...(channel && { notification: { channel_id: channel } }),
          },
        },
      }),
      signal: AbortSignal.timeout(5000),
    });
    // Our payload is fixed and valid, so 400 INVALID_ARGUMENT here means a malformed token (FCM's own guidance).
    if (res.status === 404 || res.status === 400) return 'stale' as const;
    if (!res.ok) throw new Error(`fcm send ${res.status}`);
    return 'sent' as const;
  }
}

/** Development only: logs instead of sending. Refused in production (see pushSenderProvider). */
class DevPushSender extends PushSender {
  private readonly logger = new Logger('DevPush');

  async send(token: string, m: PushMessage) {
    this.logger.warn(`Push to ${token.slice(0, 8)}…: ${m.title}: ${m.body}`);
    return 'sent' as const;
  }
}

export const pushSenderProvider = {
  provide: PushSender,
  inject: [CONFIG],
  useFactory: (c: Config): PushSender => {
    if (c.FCM_CREDENTIALS) {
      const account = parseServiceAccount(c.FCM_CREDENTIALS);
      if (!account.project_id) throw new Error('FCM_CREDENTIALS has no project_id');
      return new FcmPushSender(account as ServiceAccount & { project_id: string });
    }
    if (process.env.NODE_ENV === 'production') throw new Error('FCM_CREDENTIALS is required in production');
    return new DevPushSender();
  },
};

/**
 * Which realtime events also become a phone notification, and its text. Lock-screen text goes through Google and
 * shows to anyone holding the phone, so it carries no addresses, names or phone numbers.
 */
type P = Record<string, unknown>;
const MESSAGES: Record<string, (p: P) => Omit<PushMessage, 'event'> | null> = {
  'ride.requested': (p) => ({ title: 'New ride request', body: `PKR ${String(p.offeredFare)} offered near you`, ttlSeconds: 60, channel: 'ride_requests' }),
  'ride.offer': (p) => ({ title: 'New fare offer', body: `A driver offered PKR ${String(p.amount)}`, ttlSeconds: 60 }),
  'ride.accepted': () => ({ title: 'Ride matched', body: 'Your ride is confirmed. Open the app for the details.' }), // goes to drivers and, after auto-match or a counter, riders
  'trip.updated': (p) =>
    p.status === 'driver_arrived'
      ? { title: 'Your driver has arrived', body: 'Your driver is waiting at the pickup.' }
      : p.status === 'cancelled'
        ? { title: 'Trip cancelled', body: 'Your trip was cancelled.' }
        : null,
  // The message text stays off the lock screen.
  'chat.message': (p) => ({ title: 'New message', body: `Your ${p.from === 'driver' ? 'driver' : 'rider'} sent you a message.` }),
  'call.incoming': (p) => ({
    title: 'Incoming call',
    body: `Your ${p.from === 'driver' ? 'driver' : 'rider'} is calling. Open the app to answer.`,
    ttlSeconds: 30,
    channel: 'ride_requests', // loud, like a ringing phone
  }),
  'sos.started': () => ({ title: 'Safety alert on your trip', body: 'Open the app now.' }),
  'driver.suspended': () => ({ title: 'Account on hold', body: 'You cannot go online until a safety agent reviews your account.' }),
  'fees.unpaid': (p) => ({ title: 'Daily fee due', body: `PKR ${String(p.unpaidTotal)} unpaid. Open the app to pay.` }),
  'trip.rate': () => ({ title: 'How was your ride?', body: 'Rate your driver. It takes a second.' }),
  'fees.paid': () => ({ title: 'Fee paid', body: 'Thank you. Your payment was received.' }),
  'driver.approved': () => ({ title: 'You are approved', body: 'You can go online and take rides now.' }),
  'driver.rejected': () => ({ title: 'Registration needs changes', body: 'Open the app to see what to fix.' }),
  'driver.vehicle': (p) =>
    p.status === 'approved'
      ? { title: 'Vehicle approved', body: 'You can pick it in My vehicles before going online.' }
      : { title: 'Vehicle needs changes', body: 'Open My vehicles to see what to fix.' },
  'ride.counter': (p) => ({ title: 'Counter offer', body: `A rider offers PKR ${String(p.amount)}. Accept or decline.`, ttlSeconds: 60 }),
  'ride.counter_declined': () => ({ title: 'Counter declined', body: 'The driver kept their price. You can still accept it.', ttlSeconds: 60 }),
  'support.reply': () => ({ title: 'Support replied', body: 'Open the app to read the reply.' }), // the text stays off the lock screen
};

const MAX_TOKENS_PER_USER = 5; // phones a user can get notifications on; the oldest drop off

@Injectable()
export class PushService {
  private readonly logger = new Logger('Push');

  constructor(
    @InjectDrizzle() private readonly db: Database,
    private readonly sender: PushSender,
  ) {}

  async register(userId: string, token: string) {
    await this.db
      .insert(pushTokens)
      .values({ token, userId })
      .onConflictDoUpdate({ target: pushTokens.token, set: { userId, updatedAt: new Date() } });
    const keep = this.db
      .select({ token: pushTokens.token })
      .from(pushTokens)
      .where(eq(pushTokens.userId, userId))
      .orderBy(desc(pushTokens.updatedAt))
      .limit(MAX_TOKENS_PER_USER);
    await this.db.delete(pushTokens).where(and(eq(pushTokens.userId, userId), notInArray(pushTokens.token, keep)));
  }

  /** Only the owner can remove a token, so a leaked token can't be used to silence someone else's phone. */
  async unregister(userId: string, token: string) {
    await this.db.delete(pushTokens).where(and(eq(pushTokens.token, token), eq(pushTokens.userId, userId)));
  }

  /** Fire-and-forget from RealtimeGateway.notify: never throws, never delays the request that caused it. */
  event(userIds: string[], event: string, payload: unknown) {
    const text = MESSAGES[event]?.((payload ?? {}) as P);
    if (!text || !userIds.length) return Promise.resolve();
    return this.send(userIds, { ...text, event }).catch((e) => this.logger.error(`Push ${event} failed`, e as Error));
  }

  private async send(userIds: string[], message: PushMessage) {
    const rows = await this.db.select({ token: pushTokens.token }).from(pushTokens).where(inArray(pushTokens.userId, userIds));
    const results = await Promise.allSettled(rows.map((r) => this.sender.send(r.token, message)));
    const stale = rows.filter((_, i) => results[i].status === 'fulfilled' && results[i].value === 'stale').map((r) => r.token);
    if (stale.length) await this.db.delete(pushTokens).where(inArray(pushTokens.token, stale));
    const failed = results.filter((r) => r.status === 'rejected').length;
    if (failed) this.logger.warn(`${failed}/${rows.length} pushes for ${message.event} failed`);
  }
}

const tokenBody = { schema: z.strictObject({ token: z.string().min(20).max(4096).regex(/^[\w:.-]+$/) }) };

@Controller('me/push-token')
export class PushController {
  constructor(private readonly push: PushService) {}

  @Put()
  @HttpCode(204)
  register(@CurrentUser('id') userId: string, @Body(tokenBody) body: { token: string }) {
    return this.push.register(userId, body.token);
  }

  /** The app calls this before signing out, so the next person on the phone doesn't get this user's alerts. */
  @Delete()
  @HttpCode(204)
  unregister(@CurrentUser('id') userId: string, @Body(tokenBody) body: { token: string }) {
    return this.push.unregister(userId, body.token);
  }
}

@Global()
@Module({
  providers: [pushSenderProvider, PushService],
  controllers: [PushController],
  exports: [PushService],
})
export class PushModule {}
