import { ForbiddenException, Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { AuthenticationRegistry, JwtBearerProvider, type JwtClaims } from '@nestjs/authentication';
import { InjectDrizzle } from '@nestjs/drizzle';
import { eq } from 'drizzle-orm';
import type { Database } from '../db/database.js';
import { users } from '../db/schema.js';

export type User = { id: string; role: 'user' | 'ops' | 'admin' };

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

/** Ops and admin staff only. Runs after the global authentication guard, which sets `request.user`. */
@Injectable()
export class StaffGuard implements CanActivate {
  canActivate(context: ExecutionContext) {
    const role = context.switchToHttp().getRequest<{ user?: User }>().user?.role;
    if (role === 'ops' || role === 'admin') return true;
    throw new ForbiddenException();
  }
}
