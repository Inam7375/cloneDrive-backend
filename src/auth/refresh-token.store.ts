import { Injectable, NotFoundException } from '@nestjs/common';
import { AuthenticationStorage, type RefreshTokenRecord, type RefreshTokenStore } from '@nestjs/authentication';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, eq, gt, isNull, lt, sql } from 'drizzle-orm';
import type { Database } from '../db/database.js';
import { refreshTokens, revokedRefreshFamilies } from '../db/schema.js';

/** Postgres storage for rotating refresh tokens. A token family is one signed-in device. */
@Injectable()
export class RefreshTokenDbStore implements RefreshTokenStore {
  constructor(@InjectDrizzle() private readonly db: Database, storage: AuthenticationStorage) {
    storage.registerSource({ refreshTokens: this });
  }

  async getRefreshToken(id: string): Promise<RefreshTokenRecord | undefined> {
    const [row] = await this.db.select().from(refreshTokens).where(eq(refreshTokens.id, id));
    if (!row) return undefined;
    const { usedAt, claims, ...rest } = row;
    return { ...rest, ...(usedAt && { usedAt }), ...(claims && { claims }) };
  }

  async saveRefreshToken(record: RefreshTokenRecord) {
    await this.db.delete(refreshTokens).where(lt(refreshTokens.familyExpiresAt, record.createdAt)); // keep the table bounded
    await this.db.insert(refreshTokens).values(record);
  }

  async markRefreshTokenUsed(id: string, at: Date) {
    // One conditional write: of two concurrent refreshes with the same token, exactly one wins.
    const won = await this.db
      .update(refreshTokens)
      .set({ usedAt: at })
      .where(and(eq(refreshTokens.id, id), isNull(refreshTokens.usedAt)))
      .returning({ id: refreshTokens.id });
    return won.length === 1;
  }

  async revokeRefreshTokenFamily(familyId: string) {
    await this.db.insert(revokedRefreshFamilies).values({ familyId }).onConflictDoNothing();
  }

  async isRefreshTokenFamilyRevoked(familyId: string) {
    const [row] = await this.db
      .select({ familyId: revokedRefreshFamilies.familyId })
      .from(revokedRefreshFamilies)
      .where(eq(revokedRefreshFamilies.familyId, familyId));
    return !!row;
  }

  async revokeUserRefreshTokens(userId: string) {
    await this.db.execute(sql`
      INSERT INTO ${revokedRefreshFamilies} (family_id)
      SELECT DISTINCT family_id FROM ${refreshTokens} WHERE user_id = ${userId}
      ON CONFLICT DO NOTHING`);
  }

  /** The user's live sessions: one per device that signed in, not revoked, not expired. */
  listSessions(userId: string) {
    return this.db
      .select({
        sessionId: refreshTokens.familyId,
        deviceId: sql<string | null>`max(${refreshTokens.claims}->>'did')`,
        signedInAt: sql<Date>`min(${refreshTokens.createdAt})`.mapWith(refreshTokens.createdAt),
        lastActiveAt: sql<Date>`max(${refreshTokens.createdAt})`.mapWith(refreshTokens.createdAt),
      })
      .from(refreshTokens)
      .leftJoin(revokedRefreshFamilies, eq(revokedRefreshFamilies.familyId, refreshTokens.familyId))
      .where(
        and(eq(refreshTokens.userId, userId), isNull(revokedRefreshFamilies.familyId), gt(refreshTokens.familyExpiresAt, new Date())),
      )
      .groupBy(refreshTokens.familyId)
      .having(gt(sql`max(${refreshTokens.expiresAt})`, new Date()));
  }

  /** Signs one device out. Someone else's session id is simply not found. */
  async revokeSession(userId: string, sessionId: string) {
    const [owned] = await this.db
      .select({ id: refreshTokens.id })
      .from(refreshTokens)
      .where(and(eq(refreshTokens.familyId, sessionId), eq(refreshTokens.userId, userId)))
      .limit(1);
    if (!owned) throw new NotFoundException();
    await this.revokeRefreshTokenFamily(sessionId);
  }
}
