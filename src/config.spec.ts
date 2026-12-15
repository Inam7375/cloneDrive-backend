import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';

const required = {
  DATABASE_URL: 'postgres://app:x@localhost:5432/ride',
  JWT_SECRET: 'a'.repeat(32),
  FIELD_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  R2_ENDPOINT: 'https://r2.test',
  R2_BUCKET: 'b',
  R2_ACCESS_KEY_ID: 'k',
  R2_SECRET_ACCESS_KEY: 's',
  MFA_ENCRYPTION_KEY: 'm'.repeat(32),
  DASHBOARD_ORIGIN: 'https://admin.test',
  PAYMENT_WEBHOOK_SECRET: 'p'.repeat(32),
  TRACKING_BASE_URL: 'https://track.test',
  VALHALLA_URL: 'http://valhalla.test:8002',
  PHOTON_URL: 'http://photon.test:2322',
};

describe('loadConfig', () => {
  it('treats blank optional settings (as copied from .env.example) as unset', () => {
    const config = loadConfig({ ...required, LIVEKIT_URL: '', FCM_CREDENTIALS: '', TRUST_PROXY: '' });
    expect(config.LIVEKIT_URL).toBeUndefined();
    expect(config.FCM_CREDENTIALS).toBeUndefined();
    expect(config.TRUST_PROXY).toBeUndefined();
  });

  it('still fails on a blank required setting, naming it but not leaking values', () => {
    expect(() => loadConfig({ ...required, JWT_SECRET: '' })).toThrow(/JWT_SECRET/);
    expect(() => loadConfig({ ...required, JWT_SECRET: '' })).not.toThrow(/postgres:/);
  });
});
