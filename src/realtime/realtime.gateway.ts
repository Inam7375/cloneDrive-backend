import { type BeforeApplicationShutdown, Module } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { type OnGatewayConnection, WebSocketGateway, WebSocketServer } from '@nestjs/websockets';
import { eq } from 'drizzle-orm';
import { Subject } from 'rxjs';
import type { Server, Socket } from 'socket.io';
import { CONFIG, type Config } from '../config.js';
import type { Database } from '../db/database.js';
import { users } from '../db/schema.js';
import { PushService } from '../push/push.js';

const STAFF_ROOM = 'staff';

/**
 * Server-to-client pushes only: clients never send messages here, they act through the HTTP API.
 * Connect with `io(url, { path: '/realtime', auth: { token: <access token> } })`, wait for `ready`.
 * The socket is closed when its access token expires; the client reconnects with a fresh one,
 * so a revoked or deleted user can't keep listening.
 */
@WebSocketGateway({ path: '/realtime', serveClient: false, maxHttpBufferSize: 1024 })
export class RealtimeGateway implements OnGatewayConnection, BeforeApplicationShutdown {
  @WebSocketServer() private readonly server: Server;

  /**
   * The same staff events, for the dashboard's Server-Sent Events stream (browsers there hold a session cookie, not
   * a bearer token). shortcut: in-process, like the socket rooms; one instance only until a Redis adapter/pub-sub.
   */
  readonly staffEvents = new Subject<{ event: string; payload: unknown }>();
  /** Fires on shutdown: open event streams must end, or the HTTP server waits for them and never stops. */
  readonly shuttingDown = new Subject<void>();

  beforeApplicationShutdown() {
    this.shuttingDown.next();
  }

  constructor(
    private readonly jwt: JwtService,
    @InjectDrizzle() private readonly db: Database,
    private readonly push: PushService,
  ) {}

  async handleConnection(socket: Socket) {
    try {
      const token: unknown = socket.handshake.auth?.token;
      if (typeof token !== 'string') throw new Error('no token');
      const { sub, exp } = await this.jwt.verifyAsync<{ sub: string; exp: number }>(token);
      const [user] = await this.db.select({ id: users.id, role: users.role }).from(users).where(eq(users.id, sub));
      if (!user) throw new Error('unknown user');
      await socket.join(user.role === 'user' ? [`user:${user.id}`] : [`user:${user.id}`, STAFF_ROOM]);
      const timer = setTimeout(() => socket.disconnect(true), exp * 1000 - Date.now());
      socket.once('disconnect', () => clearTimeout(timer));
      socket.emit('ready');
    } catch {
      socket.disconnect(true);
    }
  }

  /** Also sends a phone notification for the events PushService lists (it shows only when the app isn't open). */
  notify(userIds: string[], event: string, payload: unknown) {
    if (!userIds.length) return;
    this.server.to(userIds.map((id) => `user:${id}`)).emit(event, payload);
    void this.push.event(userIds, event, payload);
  }

  /** Every connected safety agent / ops / admin (the dashboard's live alert list). */
  notifyStaff(event: string, payload: unknown) {
    this.server.to(STAFF_ROOM).emit(event, payload);
    this.staffEvents.next({ event, payload });
  }
}

@Module({
  imports: [
    JwtModule.registerAsync({
      inject: [CONFIG],
      useFactory: (c: Config) => ({ secret: c.JWT_SECRET, verifyOptions: { algorithms: ['HS256'] } }),
    }),
  ],
  providers: [RealtimeGateway],
  exports: [RealtimeGateway],
})
export class RealtimeModule {}
