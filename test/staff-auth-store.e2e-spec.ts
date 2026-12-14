import type { AuthenticationStorage } from '@nestjs/authentication';
import { authenticationStoreContract } from '@nestjs/authentication/testing';
import type { Database } from '../src/db/database.js';
import { StaffAuthDbStore } from '../src/auth/staff-auth.store.js';
import { migratedDb } from './test-app.js';

// The library's own rules for session and authenticator stores, including the concurrency races.
const db = (await migratedDb()) as unknown as Database;
const store = new StaffAuthDbStore(db, { registerSource: () => {} } as unknown as AuthenticationStorage);

describe('StaffAuthDbStore contract', () => {
  for (const c of authenticationStoreContract(() => ({ sessions: store, mfa: store }), { contracts: ['sessions', 'mfa'], concurrent: true })) {
    it(c.name, () => c.run());
  }
});
