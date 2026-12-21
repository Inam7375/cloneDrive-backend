import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, asc, desc, eq, gte, inArray, isNull, lt, lte, or, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { SmsSender } from '../auth/sms-sender.js';
import type { Database } from '../db/database.js';
import { auditLog, driverApplications, driverLocations, feeAlerts, feeBills, feeConfig, paymentEvents, trips, users } from '../db/schema.js';
import { RealtimeGateway } from '../realtime/realtime.gateway.js';
import { BillIssuer } from './bill-issuer.js';
import { addDays, BLOCK_AFTER_DAYS, feeFor, shiftDateOf, shiftWindow, type FeeTiers } from './fee-rules.js';

const DAY_MS = 86_400_000;
const CATCH_UP_DAYS = 3; // if the server was down at 04:05, the next run bills the shifts it missed
type VehicleType = 'car' | 'bike';
// shortcut: rickshaw and premium have no tiers in this (old) fee model, so they pay nothing until the 8% model replaces it.
const tiered = (v: string): v is VehicleType => v === 'car' || v === 'bike';
export type PaymentNotice = { txnId: string; billRef: string; amount: number; paidAt: string };

@Injectable()
export class FeesService {
  private readonly logger = new Logger(FeesService.name);

  constructor(
    @InjectDrizzle() private readonly db: Database,
    private readonly issuer: BillIssuer,
    private readonly sms: SmsSender,
    private readonly realtime: RealtimeGateway,
  ) {}

  /** The 04:05 job. Safe to run any number of times: bills are one per driver per shift, alerts one per driver per day. */
  async runDaily(now = new Date()) {
    const current = shiftDateOf(now);
    let billed = 0;
    for (let d = CATCH_UP_DAYS; d >= 1; d--) billed += await this.generateBills(addDays(current, -d));
    const alerted = await this.sendAlerts(now);
    const blocked = await this.takeBlockedOffline(now);
    return { billed, alerted, blocked };
  }

  async generateBills(shiftDate: string) {
    const { start, end } = shiftWindow(shiftDate);
    const tiers = await this.tiersFor(shiftDate);
    const earnings = await this.db
      .select({
        driverId: trips.driverId,
        vehicleType: driverApplications.vehicleType,
        earnings: sql<number>`sum(${trips.agreedFare})`.mapWith(Number),
      })
      .from(trips)
      .innerJoin(driverApplications, eq(driverApplications.userId, trips.driverId))
      .where(and(eq(trips.status, 'completed'), gte(trips.endedAt, start), lt(trips.endedAt, end)))
      .groupBy(trips.driverId, driverApplications.vehicleType);

    let created = 0;
    for (const row of earnings) {
      if (!tiered(row.vehicleType)) continue;
      const fee = feeFor(row.earnings, tiers[row.vehicleType]);
      if (!fee) continue;
      const [existing] = await this.db
        .select({ id: feeBills.id })
        .from(feeBills)
        .where(and(eq(feeBills.driverId, row.driverId), eq(feeBills.shiftDate, shiftDate)));
      if (existing) continue;
      try {
        const id = randomUUID();
        const billRef = await this.issuer.issue({ id, amount: fee, driverId: row.driverId });
        const inserted = await this.db
          .insert(feeBills)
          .values({ id, driverId: row.driverId, shiftDate, vehicleType: row.vehicleType, earnings: row.earnings, fee, billRef })
          .onConflictDoNothing()
          .returning({ id: feeBills.id });
        created += inserted.length;
      } catch (error) {
        // One failed driver must not stop the others; the next run retries them.
        this.logger.error(`Billing failed for driver ${row.driverId}, shift ${shiftDate}`, error as Error);
      }
    }
    return created;
  }

  /** One SMS + push per driver per day while anything is unpaid. */
  async sendAlerts(now = new Date()) {
    const today = shiftDateOf(now);
    const owing = await this.db
      .select({
        driverId: feeBills.driverId,
        phone: users.phone,
        total: sql<number>`sum(${feeBills.fee})`.mapWith(Number),
        count: sql<number>`count(*)`.mapWith(Number),
        // the earliest block date: created + 7 days, or the extension finance gave
        due: sql<Date>`min(greatest(least(${feeBills.createdAt}, ${now}) + make_interval(days => ${BLOCK_AFTER_DAYS}), coalesce(${feeBills.dueExtendedTo}, ${feeBills.createdAt})))`.mapWith(feeBills.createdAt),
        refs: sql<string>`string_agg(${feeBills.billRef}, ', ' ORDER BY ${feeBills.shiftDate})`,
      })
      .from(feeBills)
      .innerJoin(users, eq(users.id, feeBills.driverId))
      .where(eq(feeBills.status, 'unpaid'))
      .groupBy(feeBills.driverId, users.phone);

    let sent = 0;
    for (const d of owing) {
      const first = await this.db
        .insert(feeAlerts)
        .values({ driverId: d.driverId, alertDate: today, unpaidTotal: d.total })
        .onConflictDoNothing()
        .returning({ driverId: feeAlerts.driverId });
      if (!first.length) continue; // already alerted today

      const daysLeft = blocksInDays(d.due.getTime(), now);
      const when = daysLeft > 0 ? `You can't go online if it stays unpaid ${daysLeft} more day(s).` : 'You cannot go online until it is paid.';
      const message = `Fee due: PKR ${d.total} for ${d.count} day(s). Pay bill no. ${d.refs} in JazzCash or Easypaisa. ${when}`;
      this.realtime.notify([d.driverId], 'fees.unpaid', { unpaidTotal: d.total, bills: d.count, blocksInDays: daysLeft });
      try {
        await this.sms.send(d.phone, message);
      } catch (error) {
        this.logger.error(`Fee alert SMS failed for driver ${d.driverId}`, error as Error);
      }
      sent++;
    }
    return sent;
  }

  async isBlocked(driverId: string, now = new Date()) {
    const [bill] = await this.db
      .select({ id: feeBills.id })
      .from(feeBills)
      .where(and(eq(feeBills.driverId, driverId), overdue(now)))
      .limit(1);
    return !!bill;
  }

  /** Blocked drivers stop receiving ride requests right away, not just at their next "go online". */
  private async takeBlockedOffline(now: Date) {
    const blocked = this.db
      .select({ driverId: feeBills.driverId })
      .from(feeBills)
      .where(overdue(now));
    const offline = await this.db
      .update(driverLocations)
      .set({ online: false })
      .where(and(eq(driverLocations.online, true), inArray(driverLocations.driverId, blocked)))
      .returning({ driverId: driverLocations.driverId });
    return offline.length;
  }

  /** What the driver app shows: today's earnings against the tiers, and what is owed. */
  async summary(driverId: string, now = new Date()) {
    const [driver] = await this.db
      .select({ vehicleType: driverApplications.vehicleType })
      .from(driverApplications)
      .where(and(eq(driverApplications.userId, driverId), eq(driverApplications.status, 'approved')));
    if (!driver) throw new ForbiddenException('Only approved drivers have fees');

    const shiftDate = shiftDateOf(now);
    const { start } = shiftWindow(shiftDate);
    const [{ earnings }] = await this.db
      .select({ earnings: sql<number>`coalesce(sum(${trips.agreedFare}), 0)`.mapWith(Number) })
      .from(trips)
      .where(and(eq(trips.driverId, driverId), eq(trips.status, 'completed'), gte(trips.endedAt, start)));
    const tiers = (await this.tiersFor(shiftDate))[driver.vehicleType as VehicleType]; // replaced by the 8% model in step 2
    const unpaidBills = await this.db
      .select({
        id: feeBills.id,
        shiftDate: feeBills.shiftDate,
        fee: feeBills.fee,
        billRef: feeBills.billRef,
        createdAt: feeBills.createdAt,
        dueExtendedTo: feeBills.dueExtendedTo,
      })
      .from(feeBills)
      .where(and(eq(feeBills.driverId, driverId), eq(feeBills.status, 'unpaid')))
      .orderBy(asc(feeBills.shiftDate));
    const daysLeft = unpaidBills.length ? blocksInDays(Math.min(...unpaidBills.map((b) => dueAt(b, now))), now) : null;

    return {
      shiftDate,
      earningsToday: earnings,
      feeSoFar: feeFor(earnings, tiers),
      nextStep:
        earnings < tiers.halfThreshold
          ? { atEarnings: tiers.halfThreshold, fee: tiers.halfFee }
          : earnings < tiers.fullThreshold
            ? { atEarnings: tiers.fullThreshold, fee: tiers.fullFee }
            : null, // capped: everything above is the driver's
      unpaidBills,
      unpaidTotal: unpaidBills.reduce((s, b) => s + b.fee, 0),
      blocked: daysLeft !== null && daysLeft <= 0,
      blocksInDays: daysLeft,
    };
  }

  /** Applies a signed payment notice. A repeated notice (same txnId) changes nothing. */
  async recordPayment(provider: string, notice: PaymentNotice) {
    const result = await this.db.transaction(async (tx) => {
      const [event] = await tx
        .insert(paymentEvents)
        .values({ provider, providerTxnId: notice.txnId, billRef: notice.billRef, amount: notice.amount, outcome: 'received', payload: notice })
        .onConflictDoNothing()
        .returning({ id: paymentEvents.id });
      if (!event) return { outcome: 'duplicate' as const };

      const [bill] = await tx.select().from(feeBills).where(eq(feeBills.billRef, notice.billRef));
      let outcome: 'paid' | 'unknown_bill' | 'amount_mismatch' | 'not_unpaid';
      if (!bill) outcome = 'unknown_bill';
      else if (bill.fee !== notice.amount) outcome = 'amount_mismatch';
      else {
        const paid = await tx
          .update(feeBills)
          .set({ status: 'paid', paidAt: new Date(notice.paidAt) })
          .where(and(eq(feeBills.id, bill.id), eq(feeBills.status, 'unpaid')))
          .returning({ id: feeBills.id });
        outcome = paid.length ? 'paid' : 'not_unpaid';
      }
      await tx.update(paymentEvents).set({ outcome }).where(eq(paymentEvents.id, event.id));
      return { outcome, driverId: bill?.driverId };
    });
    if (result.outcome === 'paid') this.realtime.notify([result.driverId!], 'fees.paid', { billRef: notice.billRef });
    else if (result.outcome !== 'duplicate') this.logger.warn(`Payment ${notice.txnId} for ${notice.billRef}: ${result.outcome}`);
    return { outcome: result.outcome };
  }

  // ---- Staff ----

  /** Bills with the driver's name and when each blocks (or blocked) them; `phone` narrows to one driver. */
  async listBills(status: 'unpaid' | 'paid' | 'waived', page: number, phone?: string, now = new Date()) {
    const rows = await this.db
      .select({ bill: feeBills, driverName: driverApplications.fullName })
      .from(feeBills)
      .innerJoin(driverApplications, eq(driverApplications.userId, feeBills.driverId))
      .innerJoin(users, eq(users.id, feeBills.driverId))
      .where(and(eq(feeBills.status, status), phone ? eq(users.phone, phone) : undefined))
      .orderBy(asc(feeBills.shiftDate), asc(feeBills.id))
      .limit(50)
      .offset((page - 1) * 50);
    return rows.map(({ bill, driverName }) => {
      const due = dueAt(bill, now);
      return { ...bill, driverName, dueAt: new Date(due), blocking: bill.status === 'unpaid' && due <= now.getTime() };
    });
  }

  /** Pushes a bill's block date out (spec 2.3), at most 30 days from now. Audit-logged with the reason. */
  async extend(staff: { id: string; ip: string | undefined }, billId: string, until: Date, reason: string, now = new Date()) {
    if (until.getTime() <= now.getTime() || until.getTime() > now.getTime() + 30 * DAY_MS) {
      throw new BadRequestException('Pick a time in the next 30 days');
    }
    return this.db.transaction(async (tx) => {
      const [current] = await tx.select().from(feeBills).where(eq(feeBills.id, billId));
      if (!current || current.status !== 'unpaid' || current.driverId === staff.id) {
        throw new ConflictException('Only an unpaid bill of another driver can be extended');
      }
      if (until.getTime() <= dueAt(current, now)) throw new BadRequestException('The new date must be later than the current one');
      const [bill] = await tx
        .update(feeBills)
        .set({ dueExtendedTo: until })
        .where(and(eq(feeBills.id, billId), eq(feeBills.status, 'unpaid')))
        .returning();
      if (!bill) throw new ConflictException('Only an unpaid bill of another driver can be extended');
      await tx.insert(auditLog).values({
        actorId: staff.id,
        action: 'fee_bill.extended',
        target: `fee_bill:${billId}`,
        details: `to ${until.toISOString()}: ${reason}`,
        ip: staff.ip,
      });
      return { ...bill, dueAt: new Date(dueAt(bill, now)) };
    });
  }

  /** Payment notices as received (newest first), for disputes. The raw payload stays out of the list. */
  payments(outcome: string | undefined, billRef: string | undefined, page: number) {
    return this.db
      .select({
        id: paymentEvents.id,
        provider: paymentEvents.provider,
        providerTxnId: paymentEvents.providerTxnId,
        billRef: paymentEvents.billRef,
        amount: paymentEvents.amount,
        outcome: paymentEvents.outcome,
        receivedAt: paymentEvents.receivedAt,
      })
      .from(paymentEvents)
      .where(and(outcome ? eq(paymentEvents.outcome, outcome) : undefined, billRef ? eq(paymentEvents.billRef, billRef) : undefined))
      .orderBy(desc(paymentEvents.receivedAt), desc(paymentEvents.id))
      .limit(50)
      .offset((page - 1) * 50);
  }

  /** Per shift day and vehicle: fees billed, paid, waived and still unpaid (whole PKR). */
  revenue(from: string, to: string) {
    const sumWhere = (status: string) => sql<number>`coalesce(sum(${feeBills.fee}) filter (where ${feeBills.status} = ${status}), 0)`.mapWith(Number);
    return this.db
      .select({
        shiftDate: feeBills.shiftDate,
        vehicleType: feeBills.vehicleType,
        bills: sql<number>`count(*)`.mapWith(Number),
        billed: sql<number>`coalesce(sum(${feeBills.fee}), 0)`.mapWith(Number),
        paid: sumWhere('paid'),
        waived: sumWhere('waived'),
        unpaid: sumWhere('unpaid'),
      })
      .from(feeBills)
      .where(and(gte(feeBills.shiftDate, from), lte(feeBills.shiftDate, to)))
      .groupBy(feeBills.shiftDate, feeBills.vehicleType)
      .orderBy(asc(feeBills.shiftDate), asc(feeBills.vehicleType));
  }

  async waive(staff: { id: string; ip: string | undefined }, billId: string, reason: string) {
    return this.db.transaction(async (tx) => {
      const [bill] = await tx
        .update(feeBills)
        .set({ status: 'waived', waivedBy: staff.id, waivedReason: reason })
        .where(and(eq(feeBills.id, billId), eq(feeBills.status, 'unpaid'), sql`${feeBills.driverId} <> ${staff.id}`))
        .returning();
      if (!bill) throw new ConflictException('Only an unpaid bill of another driver can be waived');
      await tx.insert(auditLog).values({ actorId: staff.id, action: 'fee_bill.waived', target: `fee_bill:${billId}`, details: reason, ip: staff.ip });
      return bill;
    });
  }

  private async tiersFor(shiftDate: string): Promise<Record<VehicleType, FeeTiers>> {
    const rows = await this.db
      .select()
      .from(feeConfig)
      .where(lte(feeConfig.effectiveFrom, shiftDate))
      .orderBy(desc(feeConfig.effectiveFrom));
    const pick = (v: VehicleType) => {
      const row = rows.find((r) => r.vehicleType === v);
      if (!row) throw new Error(`No fee tiers configured for ${v} on ${shiftDate}`);
      return row;
    };
    return { car: pick('car'), bike: pick('bike') };
  }
}

/** Unpaid and past its block date: 7 days after it was created, or later if finance extended it. */
function overdue(now: Date) {
  return and(
    eq(feeBills.status, 'unpaid'),
    lte(feeBills.createdAt, new Date(now.getTime() - BLOCK_AFTER_DAYS * DAY_MS)),
    or(isNull(feeBills.dueExtendedTo), lte(feeBills.dueExtendedTo, now)),
  )!;
}

/** When this bill starts blocking the driver, in epoch ms. */
export function dueAt(bill: { createdAt: Date; dueExtendedTo: Date | null }, now = new Date()) {
  // min(now): a bill created a moment after `now` was read must not count as due later than 7 days.
  const base = Math.min(bill.createdAt.getTime(), now.getTime()) + BLOCK_AFTER_DAYS * DAY_MS;
  return Math.max(base, bill.dueExtendedTo?.getTime() ?? 0);
}

/** Whole days left before the earliest due bill blocks the driver; 0 means blocked. */
function blocksInDays(due: number, now: Date) {
  const ms = due - now.getTime();
  return ms <= 0 ? 0 : Math.ceil(ms / DAY_MS);
}
