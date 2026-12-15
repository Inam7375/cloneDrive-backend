/**
 * Staff accounts from the server: for the very first admin (no one can sign in to the dashboard yet), or when locked
 * out. After that, admins manage staff on the dashboard's Staff screen.
 *
 *   npm run staff -- add +923001234567 safety   role + authenticator (scan the QR link, type a code)
 *   npm run staff -- remove +923001234567       back to a normal user, authenticator wiped, signed out
 *
 * Roles: safety (SOS desk), ops (drivers, trips), finance (fees), admin (everything).
 * shortcut: not audit-logged (the log needs a staff actor); who ran it is only in the server's shell history.
 */
import '../load-env.js';
import { NestFactory } from '@nestjs/core';
import { MfaService, SessionService } from '@nestjs/authentication';
import { getDrizzleToken } from '@nestjs/drizzle';
import { eq } from 'drizzle-orm';
import { createInterface } from 'node:readline/promises';
import { AppModule } from '../app.module.js';
import { pkMobile } from '../auth/auth.controllers.js';
import type { Database } from '../db/database.js';
import { STAFF_ROLES, users } from '../db/schema.js';

const [command, rawPhone, role] = process.argv.slice(2);
const phone = pkMobile.safeParse(rawPhone);
if (!phone.success || !['add', 'remove'].includes(command) || (command === 'add' && !STAFF_ROLES.includes(role as never))) {
  console.error(`Usage: npm run staff -- add <phone> <${STAFF_ROLES.join('|')}>  |  npm run staff -- remove <phone>`);
  process.exit(2);
}

const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error'] });
const db = app.get<Database>(getDrizzleToken(), { strict: false });
const mfa = app.get(MfaService, { strict: false });
const sessions = app.get(SessionService, { strict: false });

try {
  if (command === 'remove') {
    const [user] = await db.update(users).set({ role: 'user' }).where(eq(users.phone, phone.data)).returning({ id: users.id });
    if (!user) throw new Error('No account with that number');
    await mfa.disable(user.id);
    await sessions.revokeAll(user.id);
    console.log('Removed: now a normal user, authenticator wiped, dashboard sessions ended.');
  } else {
    await db.insert(users).values({ phone: phone.data }).onConflictDoNothing();
    const [user] = await db
      .update(users)
      .set({ role: role as (typeof STAFF_ROLES)[number] })
      .where(eq(users.phone, phone.data))
      .returning({ id: users.id });
    await sessions.revokeAll(user.id); // a role change takes effect on the next sign-in
    if (await mfa.isEnrolled(user.id)) {
      console.log(`Role set to ${role}. Authenticator already set up.`);
    } else {
      const { uri } = await mfa.enroll(user.id, phone.data, { replace: false });
      console.log(`\nOn the staff member's phone, add this to an authenticator app (Google Authenticator, Aegis):\n\n${uri}\n`);
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      const code = (await rl.question('6-digit code from the app: ')).trim();
      rl.close();
      if (!(await mfa.confirm(user.id, code))) throw new Error('Wrong code. Run the command again.');
      const recovery = await mfa.generateRecoveryCodes(user.id);
      console.log(`\nDone. Role: ${role}. Recovery codes (each works once if the phone is lost; shown only now):\n`);
      console.log(recovery.join('\n'));
    }
  }
} catch (e) {
  console.error((e as Error).message);
  process.exitCode = 1;
} finally {
  await app.close();
}
