import { Body, Controller, ForbiddenException, Get, Injectable, Ip, Module, NotFoundException, Param, Post, Query } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { InjectDrizzle } from '@nestjs/drizzle';
import { Throttle } from '@nestjs/throttler';
import { asc, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { Staff } from '../auth/auth.js';
import { FieldCipher } from '../common/field-cipher.js';
import type { Database } from '../db/database.js';
import { auditLog, supportMessages, users } from '../db/schema.js';
import { RealtimeGateway, RealtimeModule } from '../realtime/realtime.gateway.js';

const textSchema = z.strictObject({ text: z.string().trim().min(1).max(1000) });
const listSchema = z.strictObject({ waiting: z.stringbool().optional(), page: z.coerce.number().int().min(1).max(1000).default(1) });
type Staffer = { id: string; ip: string | undefined };

/** In-app support chat: one thread per user; ops staff answer from the dashboard. */
@Injectable()
export class SupportService {
  constructor(
    @InjectDrizzle() private readonly db: Database,
    private readonly cipher: FieldCipher,
    private readonly realtime: RealtimeGateway,
  ) {}

  async thread(userId: string) {
    const rows = await this.db.select().from(supportMessages).where(eq(supportMessages.userId, userId)).orderBy(asc(supportMessages.id)).limit(500);
    return rows.map((m) => ({ id: m.id, text: this.cipher.decrypt(m.sealed), fromSupport: m.staffId !== null, at: m.createdAt }));
  }

  async write(userId: string, text: string) {
    const [m] = await this.db.insert(supportMessages).values({ userId, sealed: this.cipher.encrypt(text) }).returning();
    this.realtime.notifyStaff('support.message', { userId, id: m.id }); // no text: staff open the thread to read it
    return { id: m.id, text, fromSupport: false, at: m.createdAt };
  }

  // ---- Staff ----

  /** Threads, newest activity first; `waiting` = the user wrote last. No message text here. */
  threads(waiting: boolean | undefined, page: number) {
    const last = this.db
      .select({
        userId: supportMessages.userId,
        lastAt: sql<Date>`max(${supportMessages.createdAt})`.mapWith(supportMessages.createdAt).as('last_at'),
        waiting: sql<boolean>`(array_agg(${supportMessages.staffId} order by ${supportMessages.id} desc))[1] is null`.as('waiting'),
      })
      .from(supportMessages)
      .groupBy(supportMessages.userId)
      .as('last');
    return this.db
      .select({ userId: last.userId, phone: users.phone, name: users.name, lastAt: last.lastAt, waiting: last.waiting })
      .from(last)
      .innerJoin(users, eq(users.id, last.userId))
      .where(waiting === undefined ? undefined : eq(last.waiting, waiting))
      .orderBy(desc(last.lastAt))
      .limit(50)
      .offset((page - 1) * 50);
  }

  /** Reading someone's thread is audit-logged. Staff never handle their own thread. */
  async staffThread(staff: Staffer, userId: string) {
    this.notOwn(staff, userId);
    const [user] = await this.db.select({ phone: users.phone, name: users.name }).from(users).where(eq(users.id, userId));
    if (!user) throw new NotFoundException();
    await this.db.insert(auditLog).values({ actorId: staff.id, action: 'support.viewed', target: `user:${userId}`, ip: staff.ip });
    return { user: { id: userId, ...user }, messages: await this.thread(userId) };
  }

  async reply(staff: Staffer, userId: string, text: string) {
    this.notOwn(staff, userId);
    const [user] = await this.db.select({ id: users.id }).from(users).where(eq(users.id, userId));
    if (!user) throw new NotFoundException();
    const [m] = await this.db.insert(supportMessages).values({ userId, staffId: staff.id, sealed: this.cipher.encrypt(text) }).returning();
    await this.db.insert(auditLog).values({ actorId: staff.id, action: 'support.replied', target: `user:${userId}`, ip: staff.ip });
    this.realtime.notify([userId], 'support.reply', { id: m.id, text, at: m.createdAt });
    return { id: m.id, text, fromSupport: true, at: m.createdAt };
  }

  private notOwn(staff: Staffer, userId: string) {
    if (staff.id === userId) throw new ForbiddenException('Another staff member must handle your own support thread');
  }
}

@Controller('me/support')
export class SupportController {
  constructor(private readonly support: SupportService) {}

  @Get()
  thread(@CurrentUser('id') userId: string) {
    return this.support.thread(userId);
  }

  @Post()
  @Throttle({ default: { limit: 20, ttl: 600_000 } })
  write(@CurrentUser('id') userId: string, @Body({ schema: textSchema }) body: z.infer<typeof textSchema>) {
    return this.support.write(userId, body.text);
  }
}

const userId = { schema: z.uuid() };

@Controller('admin/support')
@Staff('ops')
export class AdminSupportController {
  constructor(private readonly support: SupportService) {}

  @Get()
  threads(@Query({ schema: listSchema }) q: z.infer<typeof listSchema>) {
    return this.support.threads(q.waiting, q.page);
  }

  @Get(':userId')
  thread(@CurrentUser('id') staffId: string, @Ip() ip: string, @Param('userId', userId) id: string) {
    return this.support.staffThread({ id: staffId, ip }, id);
  }

  @Post(':userId')
  reply(@CurrentUser('id') staffId: string, @Ip() ip: string, @Param('userId', userId) id: string, @Body({ schema: textSchema }) body: z.infer<typeof textSchema>) {
    return this.support.reply({ id: staffId, ip }, id, body.text);
  }
}

@Module({ imports: [RealtimeModule], controllers: [SupportController, AdminSupportController], providers: [SupportService] })
export class SupportModule {}
