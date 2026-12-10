import type { AuthenticationStorage } from '@nestjs/authentication';
import { authenticationStoreContract } from '@nestjs/authentication/testing';
import type { Database } from '../src/db/database.js';
import { RefreshTokenDbStore } from '../src/auth/refresh-token.store.js';
import { migratedDb } from './test-app.js';

// The library's own rules for a refresh-token store, including the concurrent-reuse race.
const db = (await migratedDb()) as unknown as Database;
const store = new RefreshTokenDbStore(db, { registerSource: () => {} } as unknown as AuthenticationStorage);

describe('RefreshTokenDbStore contract', () => {
  for (const c of authenticationStoreContract(() => ({ refreshTokens: store }), { contracts: ['refreshTokens'], concurrent: true })) {
    it(c.name, () => c.run());
  }
});
