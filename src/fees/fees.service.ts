import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, asc, desc, eq, gte, inArray, isNull, lt, lte, or, sql } from 'drizzle-orm';
import { SmsSender } from '../auth/sms-sender.js';
import type { Database } from '../db/database.js';
import {
  auditLog,
  driverApplications,
  driverLocations,
  feeAlerts,
  feeBills,
  feeConfig,
  feeTopups,
  paymentEvents,
  rideRequests,
  trips,
  users,
  type VehicleType,
} from '../db/schema.js';
import { RealtimeGateway } from '../realtime/realtime.gateway.js';
import { addDays, BLOCK_ON_DAY, blocksAt, feeFor, REMIND_AFTER_DAYS, shiftDateOf, shiftWindow, type FeeRule } from './fee-rules.js';
import { newRef, PaymentProvider } from './payment-provider.js';

const DAY_MS = 86_400_000;
const CATCH_UP_DAYS = 3; // if the server was down at 04:05, the next run bills the shifts it missed
export type PaymentNotice = { txnId: string; billRef: string; amount: number; paidAt: string };

@Injectable()
export class FeesService {
  private readonly logger = new Logger(FeesService.name);

  constructor(
    @InjectDrizzle() private readonly db: Database,
    private readonly provider: PaymentProvider,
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
    const rules = await this.rulesFor(shiftDate);
    const earnings = await this.db
      .select({
        driverId: trips.driverId,
        // The type each trip was matched under (drivers can switch vehicles between shift days).
        vehicleType: rideRequests.vehicleType,
        earnings: sql<number>`sum(${trips.agreedFare})`.mapWith(Number),
        fares: sql<number[]>`array_agg(${trips.agreedFare})`,
      })
      .from(trips)
      .innerJoin(rideRequests, eq(rideRequests.id, trips.rideRequestId))
      .where(and(eq(trips.status, 'completed'), gte(trips.endedAt, start), lt(trips.endedAt, end)))
      .groupBy(trips.driverId, rideRequests.vehicleType);

    let created = 0;
    for (const row of earnings) {
      const rule = rules[row.vehicleType];
      const fee = feeFor(row.fares, rule);
      if (!fee) continue;
      const [existing] = await this.db
        .select({ id: feeBills.id })
        .from(feeBills)
        .where(and(eq(feeBills.driverId, row.driverId), eq(feeBills.shiftDate, shiftDate)));
      if (existing) continue;
      try {
        const inserted = await this.db
          .insert(feeBills)
          .values({ driverId: row.driverId, shiftDate, vehicleType: row.vehicleType, earnings: row.earnings, fee, capped: fee >= rule.dailyCap, billRef: newRef('FEE') })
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

  /** One SMS + push per driver per day once their oldest unpaid day is 2 days old. */
  async sendAlerts(now = new Date()) {
    const today = shiftDateOf(now);
    const owing = await this.db
      .select({
        driverId: feeBills.driverId,
        phone: users.phone,
        total: sql<number>`sum(${feeBills.fee})`.mapWith(Number),
        count: sql<number>`count(*)`.mapWith(Number),
        oldest: sql<string>`min(${feeBills.shiftDate})`,
        extendedTo: sql<Date | null>`max(${feeBills.dueExtendedTo})`.mapWith(feeBills.createdAt),
      })
      .from(feeBills)
      .innerJoin(users, eq(users.id, feeBills.driverId))
      .where(eq(feeBills.status, 'unpaid'))
      .groupBy(feeBills.driverId, users.phone)
      .having(sql`min(${feeBills.shiftDate}) <= ${addDays(today, -REMIND_AFTER_DAYS)}`);

    let sent = 0;
    for (const d of owing) {
      const first = await this.db
        .insert(feeAlerts)
        .values({ driverId: d.driverId, alertDate: today, unpaidTotal: d.total })
        .onConflictDoNothing()
        .returning({ driverId: feeAlerts.driverId });
      if (!first.length) continue; // already alerted today

      const daysLeft = blocksInDays(dueAt({ shiftDate: d.oldest, dueExtendedTo: d.extendedTo }), now);
      const when = daysLeft > 0 ? `You can't go online if it stays unpaid ${daysLeft} more day(s).` : 'You cannot go online until it is paid.';
      const message = `KLONE fee due: PKR ${d.total} for ${d.count} day(s). Pay in the app: Wallet > Pay. ${when}`;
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

  /** Days in a row the driver filled the cap, ending yesterday, plus today once today's cap is filled. */
  async capStreak(driverId: string, capReachedToday: boolean, now = new Date()) {
    const capped = new Set(
      (
        await this.db
          .select({ shiftDate: feeBills.shiftDate })
          .from(feeBills)
          .where(and(eq(feeBills.driverId, driverId), eq(feeBills.capped, true), gte(feeBills.shiftDate, addDays(shiftDateOf(now), -366))))
      ).map((b) => b.shiftDate),
    );
    let streak = capReachedToday ? 1 : 0;
    for (let day = addDays(shiftDateOf(now), -1); capped.has(day); day = addDays(day, -1)) streak++;
    return streak;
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
    const fares = (
      await this.db
        .select({ fare: trips.agreedFare })
        .from(trips)
        .where(and(eq(trips.driverId, driverId), eq(trips.status, 'completed'), gte(trips.endedAt, start)))
    ).map((t) => t.fare);
    const rule = (await this.rulesFor(shiftDate))[driver.vehicleType];
    const feeToday = feeFor(fares, rule);
    const unpaidBills = await this.db
      .select({
        id: feeBills.id,
        shiftDate: feeBills.shiftDate,
        fee: feeBills.fee,
        createdAt: feeBills.createdAt,
        dueExtendedTo: feeBills.dueExtendedTo,
      })
      .from(feeBills)
      .where(and(eq(feeBills.driverId, driverId), eq(feeBills.status, 'unpaid')))
      .orderBy(asc(feeBills.shiftDate));
    const daysLeft = unpaidBills.length ? blocksInDays(Math.min(...unpaidBills.map((b) => dueAt(b))), now) : null;

    return {
      shiftDate,
      vehicleType: driver.vehicleType,
      percent: rule.percent,
      dailyCap: rule.dailyCap,
      ridesToday: fares.length,
      earningsToday: fares.reduce((s, f) => s + f, 0),
      feeToday, // billed tomorrow at 04:05
      capReached: feeToday >= rule.dailyCap, // the rest of today's rides are free
      unpaidBills: unpaidBills.map((b) => ({ ...b, blocksAt: new Date(dueAt(b)) })),
      unpaidTotal: unpaidBills.reduce((s, b) => s + b.fee, 0),
      blocked: daysLeft !== null && daysLeft <= 0,
      blocksInDays: daysLeft,
    };
  }

  /**
   * "Pay" in the app: one checkout for every unpaid day. No advance payments: with nothing owed there is nothing to pay.
   * Starting a new one cancels the driver's older pending checkouts, so the same days are never paid twice.
   */
  async topUp(driverId: string) {
    const unpaid = await this.db
      .select({ id: feeBills.id, fee: feeBills.fee })
      .from(feeBills)
      .where(and(eq(feeBills.driverId, driverId), eq(feeBills.status, 'unpaid')));
    if (!unpaid.length) throw new ConflictException('Nothing to pay');
    const amount = unpaid.reduce((s, b) => s + b.fee, 0);
    const ref = newRef('TOP');
    await this.db.transaction(async (tx) => {
      await tx
        .update(feeTopups)
        .set({ status: 'cancelled' })
        .where(and(eq(feeTopups.driverId, driverId), eq(feeTopups.status, 'pending')));
      await tx.insert(feeTopups).values({ driverId, ref, amount, billIds: unpaid.map((b) => b.id) });
    });
    const { checkoutUrl } = await this.provider.checkout({ ref, amount, driverId });
    return { ref, amount, days: unpaid.length, checkoutUrl };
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

      let outcome: 'paid' | 'unknown_bill' | 'amount_mismatch' | 'not_unpaid';
      const [topup] = await tx.select().from(feeTopups).where(eq(feeTopups.ref, notice.billRef));
      if (topup) {
        if (topup.amount !== notice.amount) outcome = 'amount_mismatch';
        else {
          const paid = await tx
            .update(feeTopups)
            .set({ status: 'paid', paidAt: new Date(notice.paidAt) })
            .where(and(eq(feeTopups.id, topup.id), eq(feeTopups.status, 'pending')))
            .returning({ id: feeTopups.id });
          // A cancelled or already-paid checkout that still took money: finance refunds it from the payments list.
          outcome = paid.length ? 'paid' : 'not_unpaid';
          if (paid.length)
            await tx
              .update(feeBills)
              .set({ status: 'paid', paidAt: new Date(notice.paidAt) })
              .where(and(inArray(feeBills.id, topup.billIds), eq(feeBills.status, 'unpaid')));
        }
        await tx.update(paymentEvents).set({ outcome }).where(eq(paymentEvents.id, event.id));
        return { outcome, driverId: topup.driverId };
      }

      const [bill] = await tx.select().from(feeBills).where(eq(feeBills.billRef, notice.billRef));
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
      const due = dueAt(bill);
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
      if (until.getTime() <= dueAt(current)) throw new BadRequestException('The new date must be later than the current one');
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
      return { ...bill, dueAt: new Date(dueAt(bill)) };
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

  /** The percent and cap per vehicle type in force on that shift day. */
  private async rulesFor(shiftDate: string): Promise<Record<VehicleType, FeeRule>> {
    const rows = await this.db
      .select()
      .from(feeConfig)
      .where(lte(feeConfig.effectiveFrom, shiftDate))
      .orderBy(desc(feeConfig.effectiveFrom));
    const pick = (v: VehicleType) => {
      const row = rows.find((r) => r.vehicleType === v);
      if (!row) throw new Error(`No fee rate configured for ${v} on ${shiftDate}`);
      return row;
    };
    return { bike: pick('bike'), rickshaw: pick('rickshaw'), car: pick('car'), premium: pick('premium') };
  }
}

/** Unpaid and past its block date: the start of its 5th day, or later if finance extended it. */
function overdue(now: Date) {
  return and(
    eq(feeBills.status, 'unpaid'),
    lte(feeBills.shiftDate, addDays(shiftDateOf(now), -(BLOCK_ON_DAY - 1))),
    or(isNull(feeBills.dueExtendedTo), lte(feeBills.dueExtendedTo, now)),
  )!;
}

/** When this day's dues start blocking the driver, in epoch ms. */
export function dueAt(bill: { shiftDate: string; dueExtendedTo: Date | null }) {
  return Math.max(blocksAt(bill.shiftDate).getTime(), bill.dueExtendedTo?.getTime() ?? 0);
}

/** Whole days left before the earliest due bill blocks the driver; 0 means blocked. */
function blocksInDays(due: number, now: Date) {
  const ms = due - now.getTime();
  return ms <= 0 ? 0 : Math.ceil(ms / DAY_MS);
}
