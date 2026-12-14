import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  Injectable,
  Ip,
  Module,
  NotFoundException,
  Param,
  Post,
  Put,
} from '@nestjs/common';
import { CurrentUser, MfaService, SessionService } from '@nestjs/authentication';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, asc, eq, inArray, max, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import { pkMobile } from '../auth/auth.controllers.js';
import { Staff, type StaffRole } from '../auth/auth.js';
import type { Database } from '../db/database.js';
import { auditLog, mfaTotp, STAFF_ROLES, staffInvites, users } from '../db/schema.js';

export const INVITE_HOURS = 24;
type Actor = { id: string; ip: string | undefined };

const addSchema = z.strictObject({ phone: pkMobile, role: z.enum(STAFF_ROLES) });
const roleSchema = z.strictObject({ role: z.enum(STAFF_ROLES) });

/**
 * Staff and their roles (spec 2.6, admin). Adding someone gives them a 24-hour invite: their first dashboard
 * sign-in (SMS code) sets up their authenticator. A role change, removal or authenticator reset ends their sessions.
 * Admins can't change their own account, so nobody locks themselves out or grants themselves anything.
 */
@Injectable()
export class StaffService {
  constructor(
    @InjectDrizzle() private readonly db: Database,
    private readonly mfa: MfaService,
    private readonly sessions: SessionService,
  ) {}

  async list() {
    const rows = await this.db
      .select({
        id: users.id,
        phone: users.phone,
        name: users.name,
        role: users.role,
        authenticator: sql<boolean>`coalesce(${mfaTotp.confirmed}, false)`,
        inviteExpiresAt: staffInvites.expiresAt,
      })
      .from(users)
      .leftJoin(mfaTotp, eq(mfaTotp.userId, sql`${users.id}::text`))
      .leftJoin(staffInvites, eq(staffInvites.userId, users.id))
      .where(ne(users.role, 'user'))
      .orderBy(asc(users.role), asc(users.phone));
    const signIns = rows.length
      ? await this.db
          .select({ actorId: auditLog.actorId, at: max(auditLog.createdAt) })
          .from(auditLog)
          .where(and(inArray(auditLog.actorId, rows.map((r) => r.id)), sql`${auditLog.action} like 'staff.signed_in%'`))
          .groupBy(auditLog.actorId)
      : [];
    const last = new Map(signIns.map((s) => [s.actorId, s.at]));
    return rows.map((r) => ({ ...r, lastSignInAt: last.get(r.id) ?? null }));
  }

  async add(admin: Actor, phone: string, role: StaffRole) {
    await this.db.insert(users).values({ phone }).onConflictDoNothing();
    const [user] = await this.db.select({ id: users.id }).from(users).where(eq(users.phone, phone));
    this.notSelf(admin, user.id);
    await this.db.update(users).set({ role }).where(eq(users.id, user.id));
    await this.sessions.revokeAll(user.id);
    if (!(await this.mfa.isEnrolled(user.id))) await this.invite(user.id, admin.id);
    await this.audit(admin, 'staff.added', user.id, role);
    return this.one(user.id);
  }

  async setRole(admin: Actor, userId: string, role: StaffRole) {
    this.notSelf(admin, userId);
    const [done] = await this.db
      .update(users)
      .set({ role })
      .where(and(eq(users.id, userId), ne(users.role, 'user')))
      .returning({ id: users.id });
    if (!done) throw new NotFoundException('No staff member with this id');
    await this.sessions.revokeAll(userId); // the new role applies from their next sign-in
    await this.audit(admin, 'staff.role_changed', userId, role);
    return this.one(userId);
  }

  async remove(admin: Actor, userId: string) {
    this.notSelf(admin, userId);
    const [done] = await this.db
      .update(users)
      .set({ role: 'user' })
      .where(and(eq(users.id, userId), ne(users.role, 'user')))
      .returning({ id: users.id });
    if (!done) throw new NotFoundException('No staff member with this id');
    await this.wipe(userId);
    await this.audit(admin, 'staff.removed', userId);
  }

  /** Lost or replaced phone: the old authenticator stops working and a new 24-hour invite starts. */
  async resetAuthenticator(admin: Actor, userId: string) {
    this.notSelf(admin, userId);
    const [staff] = await this.db.select({ id: users.id }).from(users).where(and(eq(users.id, userId), ne(users.role, 'user')));
    if (!staff) throw new NotFoundException('No staff member with this id');
    await this.wipe(userId);
    await this.invite(userId, admin.id);
    await this.audit(admin, 'staff.authenticator_reset', userId);
    return this.one(userId);
  }

  private async one(userId: string) {
    return (await this.list()).find((s) => s.id === userId)!;
  }

  private async invite(userId: string, createdBy: string) {
    const values = { createdBy, expiresAt: new Date(Date.now() + INVITE_HOURS * 3_600_000), ticketHash: null, ticketExpiresAt: null };
    await this.db
      .insert(staffInvites)
      .values({ userId, ...values })
      .onConflictDoUpdate({ target: staffInvites.userId, set: values });
  }

  private async wipe(userId: string) {
    await this.mfa.disable(userId);
    await this.sessions.revokeAll(userId);
    await this.db.delete(staffInvites).where(eq(staffInvites.userId, userId));
  }

  private notSelf(admin: Actor, userId: string) {
    if (admin.id === userId) throw new ForbiddenException('Admins cannot change their own staff account');
  }

  private audit(admin: Actor, action: string, userId: string, details?: string) {
    return this.db.insert(auditLog).values({ actorId: admin.id, action, target: `user:${userId}`, details, ip: admin.ip });
  }
}

const id = { schema: z.uuid() };

@Controller('admin/staff')
@Staff() // admin only
export class StaffController {
  constructor(private readonly staff: StaffService) {}

  @Get()
  list() {
    return this.staff.list();
  }

  @Post()
  add(@CurrentUser('id') adminId: string, @Ip() ip: string, @Body({ schema: addSchema }) body: z.infer<typeof addSchema>) {
    return this.staff.add({ id: adminId, ip }, body.phone, body.role);
  }

  @Put(':id/role')
  setRole(@CurrentUser('id') adminId: string, @Ip() ip: string, @Param('id', id) userId: string, @Body({ schema: roleSchema }) body: z.infer<typeof roleSchema>) {
    return this.staff.setRole({ id: adminId, ip }, userId, body.role);
  }

  @Post(':id/reset-authenticator')
  @HttpCode(200)
  reset(@CurrentUser('id') adminId: string, @Ip() ip: string, @Param('id', id) userId: string) {
    return this.staff.resetAuthenticator({ id: adminId, ip }, userId);
  }

  @Delete(':id')
  @HttpCode(204)
  remove(@CurrentUser('id') adminId: string, @Ip() ip: string, @Param('id', id) userId: string) {
    return this.staff.remove({ id: adminId, ip }, userId);
  }
}

@Module({ controllers: [StaffController], providers: [StaffService] })
export class StaffModule {}
