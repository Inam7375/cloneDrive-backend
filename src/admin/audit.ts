import { Controller, Get, Injectable, Module, Query } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, desc, eq, gte, like, lt, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { pkMobile } from '../auth/auth.controllers.js';
import { Staff } from '../auth/auth.js';
import type { Database } from '../db/database.js';
import { auditLog, users } from '../db/schema.js';

export const auditQuerySchema = z.strictObject({
  phone: pkMobile.optional(), // who did it
  action: z.string().regex(/^[a-z_.]{1,60}$/).optional(), // prefix, e.g. "sos." or "fee_bill.waived"
  target: z.string().regex(/^[a-z_]+:[A-Za-z0-9:_-]{1,100}$/).optional(), // exact, e.g. "driver:<id>"
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  page: z.coerce.number().int().min(1).max(1000).default(1),
});

const pkDayStart = (d: string) => new Date(`${d}T00:00:00+05:00`);

/** The audit log (append-only), newest first, 100 a page: admin only (spec 2.6). */
@Injectable()
export class AuditService {
  constructor(@InjectDrizzle() private readonly db: Database) {}

  list(q: z.infer<typeof auditQuerySchema>) {
    const filters: (SQL | undefined)[] = [
      q.phone ? eq(users.phone, q.phone) : undefined,
      // like() with the prefix escaped: the regex allows "_", which LIKE treats as a wildcard
      q.action ? like(auditLog.action, `${q.action.replace(/_/g, '\\_')}%`) : undefined,
      q.target ? eq(auditLog.target, q.target) : undefined,
      q.from ? gte(auditLog.createdAt, pkDayStart(q.from)) : undefined,
      q.to ? lt(auditLog.createdAt, new Date(pkDayStart(q.to).getTime() + 86_400_000)) : undefined,
    ];
    return this.db
      .select({
        id: auditLog.id,
        at: auditLog.createdAt,
        actorId: auditLog.actorId,
        actorPhone: users.phone,
        actorName: users.name,
        actorRole: users.role,
        action: auditLog.action,
        target: auditLog.target,
        details: auditLog.details,
        ip: auditLog.ip,
      })
      .from(auditLog)
      .innerJoin(users, eq(users.id, auditLog.actorId))
      .where(and(...filters))
      .orderBy(desc(auditLog.id))
      .limit(100)
      .offset((q.page - 1) * 100);
  }
}

@Controller('admin/audit')
@Staff() // admin only
export class AuditController {
  constructor(private readonly audit: AuditService) {}

  @Get()
  list(@Query({ schema: auditQuerySchema }) q: z.infer<typeof auditQuerySchema>) {
    return this.audit.list(q);
  }
}

@Module({ controllers: [AuditController], providers: [AuditService] })
export class AuditModule {}
