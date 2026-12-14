import {
  applyDecorators,
  ForbiddenException,
  Injectable,
  SetMetadata,
  UseGuards,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  Authenticate,
  AuthenticationRegistry,
  JwtBearerProvider,
  SessionCookieProvider,
  type JwtClaims,
  type SessionRecord,
} from '@nestjs/authentication';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, eq, ne } from 'drizzle-orm';
import type { Database } from '../db/database.js';
import { STAFF_ROLES, users } from '../db/schema.js';

export type StaffRole = (typeof STAFF_ROLES)[number];
export type User = { id: string; role: 'user' | StaffRole };

declare module '@nestjs/authentication' {
  interface AuthenticationTypes {
    user: User;
  }
}

/** Verifies the bearer token, then loads the user on every request so a role change or deletion applies at once. */
@Injectable()
export class JwtAuth extends JwtBearerProvider<User> {
  constructor(@InjectDrizzle() private readonly db: Database, registry: AuthenticationRegistry) {
    super();
    registry.registerProvider(this);
  }

  async validate({ sub }: JwtClaims) {
    if (!sub) return null;
    const [user] = await this.db.select({ id: users.id, role: users.role }).from(users).where(eq(users.id, sub));
    return user ?? null;
  }
}

/**
 * Dashboard sessions (HttpOnly cookie). Loads the user fresh on every request; a user who is no longer staff
 * gets null, which ends the session at once.
 */
@Injectable()
export class StaffSessionAuth extends SessionCookieProvider<User> {
  constructor(@InjectDrizzle() private readonly db: Database, registry: AuthenticationRegistry) {
    super();
    registry.registerProvider(this, { order: 1 }); // after bearer tokens (JwtAuth)
  }

  async validate({ userId }: SessionRecord) {
    const [user] = await this.db
      .select({ id: users.id, role: users.role })
      .from(users)
      .where(and(eq(users.id, userId), ne(users.role, 'user')));
    return user ?? null;
  }
}

const ROLES = Symbol('staffRoles');

@Injectable()
class StaffRolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext) {
    const allowed = this.reflector.getAllAndOverride<StaffRole[]>(ROLES, [context.getHandler(), context.getClass()]);
    const role = context.switchToHttp().getRequest<{ user?: User }>().user?.role;
    if (role === 'admin' || (role && (allowed as string[]).includes(role))) return true;
    throw new ForbiddenException();
  }
}

/**
 * Dashboard routes: only a staff browser session that passed the authenticator code (spec §6: staff TOTP 2FA,
 * 30 min idle timeout), and only these roles (admin always). App bearer tokens never work here, even a staff
 * member's: their OTP sign-in is one factor.
 */
export const Staff = (...roles: StaffRole[]) =>
  applyDecorators(
    Authenticate({ mfa: true, providers: [StaffSessionAuth] }),
    SetMetadata(ROLES, roles),
    UseGuards(StaffRolesGuard),
  );
