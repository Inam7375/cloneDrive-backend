import { Injectable } from '@nestjs/common';
import {
  AuthenticationStorage,
  type MfaStore,
  type SessionRecord,
  type SessionStore,
  type TotpRecord,
} from '@nestjs/authentication';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, count, eq, gt, lt, sql } from 'drizzle-orm';
import type { Database } from '../db/database.js';
import { mfaFailures, mfaRecoveryCodes, mfaTotp, staffSessions } from '../db/schema.js';

/** Postgres storage for dashboard sessions and staff authenticators. Each method follows the library's contract. */
@Injectable()
export class StaffAuthDbStore implements SessionStore, MfaStore {
  constructor(@InjectDrizzle() private readonly db: Database, storage: AuthenticationStorage) {
    storage.registerSource({ sessions: this, mfa: this });
  }

  // ---- Sessions ----

  async getSession(id: string): Promise<SessionRecord | undefined> {
    const [row] = await this.db.select().from(staffSessions).where(eq(staffSessions.id, id));
    return row ? toSession(row) : undefined;
  }

  async createSession({ id, userId, createdAt, expiresAt, lastActiveAt, mfa, metadata }: SessionRecord) {
    await this.db.delete(staffSessions).where(lt(staffSessions.expiresAt, createdAt)); // keep the table bounded
    await this.db.insert(staffSessions).values({ id, userId, createdAt, expiresAt, lastActiveAt, mfa, metadata });
  }

  async touchSession(id: string, lastActiveAt: Date) {
    await this.db
      .update(staffSessions)
      .set({ lastActiveAt })
      .where(and(eq(staffSessions.id, id), lt(staffSessions.lastActiveAt, lastActiveAt)));
  }

  async deleteSession(id: string) {
    const gone = await this.db.delete(staffSessions).where(eq(staffSessions.id, id)).returning({ id: staffSessions.id });
    return gone.length === 1;
  }

  async listUserSessions(userId: string) {
    return (await this.db.select().from(staffSessions).where(eq(staffSessions.userId, userId))).map(toSession);
  }

  async deleteUserSessions(userId: string) {
    await this.db.delete(staffSessions).where(eq(staffSessions.userId, userId));
  }

  // ---- Authenticator (TOTP) ----

  async getTotp(userId: string): Promise<TotpRecord | undefined> {
    const [row] = await this.db.select().from(mfaTotp).where(eq(mfaTotp.userId, userId));
    if (!row) return undefined;
    return {
      secret: row.secret,
      confirmed: row.confirmed,
      ...(row.pendingSecret != null && { pendingSecret: row.pendingSecret }),
      ...(row.lastUsedStep != null && { lastUsedStep: row.lastUsedStep }),
    };
  }

  async saveTotp(userId: string, record: TotpRecord | null) {
    if (!record) {
      await this.db.delete(mfaTotp).where(eq(mfaTotp.userId, userId));
      return;
    }
    const values = {
      secret: record.secret,
      confirmed: record.confirmed,
      pendingSecret: record.pendingSecret ?? null,
      lastUsedStep: record.lastUsedStep ?? null,
    };
    await this.db
      .insert(mfaTotp)
      .values({ userId, ...values })
      .onConflictDoUpdate({
        target: mfaTotp.userId,
        // never lower the claimed step: a record read before a concurrent claim must not reopen it
        set: { ...values, lastUsedStep: sql`greatest(${mfaTotp.lastUsedStep}, excluded.last_used_step)` },
      });
  }

  async claimTotpStep(userId: string, step: number) {
    const won = await this.db
      .update(mfaTotp)
      .set({ lastUsedStep: step })
      .where(and(eq(mfaTotp.userId, userId), sql`(${mfaTotp.lastUsedStep} is null or ${mfaTotp.lastUsedStep} < ${step})`))
      .returning({ userId: mfaTotp.userId });
    return won.length === 1;
  }

  async saveRecoveryCodes(userId: string, hashes: string[]) {
    await this.db.transaction(async (tx) => {
      await tx.delete(mfaRecoveryCodes).where(eq(mfaRecoveryCodes.userId, userId));
      if (hashes.length) await tx.insert(mfaRecoveryCodes).values(hashes.map((hash) => ({ userId, hash })));
    });
  }

  async consumeRecoveryCode(userId: string, hash: string) {
    const gone = await this.db
      .delete(mfaRecoveryCodes)
      .where(and(eq(mfaRecoveryCodes.userId, userId), eq(mfaRecoveryCodes.hash, hash)))
      .returning({ hash: mfaRecoveryCodes.hash });
    return gone.length === 1;
  }

  async countRecoveryCodes(userId: string) {
    const [{ n }] = await this.db.select({ n: count() }).from(mfaRecoveryCodes).where(eq(mfaRecoveryCodes.userId, userId));
    return n;
  }

  async recordMfaFailure(userId: string, windowMs: number, now: number) {
    await this.db.insert(mfaFailures).values({ userId, at: new Date(now) });
    await this.db.delete(mfaFailures).where(and(eq(mfaFailures.userId, userId), lt(mfaFailures.at, new Date(now - 86_400_000))));
    return this.countMfaFailures(userId, windowMs, now);
  }

  async countMfaFailures(userId: string, windowMs: number, now: number) {
    const [{ n }] = await this.db
      .select({ n: count() })
      .from(mfaFailures)
      .where(and(eq(mfaFailures.userId, userId), gt(mfaFailures.at, new Date(now - windowMs)), sql`${mfaFailures.at} <= ${new Date(now)}`));
    return n;
  }

  async clearMfaFailures(userId: string) {
    await this.db.delete(mfaFailures).where(eq(mfaFailures.userId, userId));
  }
}

function toSession(row: typeof staffSessions.$inferSelect): SessionRecord {
  const { mfa, metadata, ...rest } = row;
  return { ...rest, ...(mfa && { mfa }), ...(metadata && { metadata }) };
}
