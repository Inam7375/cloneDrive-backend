import { z } from 'zod';

const schema = z.object({
  PORT: z.coerce.number().int().default(3000),
  DATABASE_URL: z.url(),
  JWT_SECRET: z.string().min(32),
  FIELD_ENCRYPTION_KEY: z
    .string()
    .refine((v) => Buffer.from(v, 'base64').length === 32, 'must be 32 random bytes, base64'),
  R2_ENDPOINT: z.url(),
  R2_BUCKET: z.string().min(1),
  R2_ACCESS_KEY_ID: z.string().min(1),
  R2_SECRET_ACCESS_KEY: z.string().min(1),
  // Encrypts staff authenticator (TOTP) secrets at rest: a random secret of 32+ characters, not a password.
  MFA_ENCRYPTION_KEY: z.string().min(32),
  // The web dashboard's origin, e.g. https://admin.example.pk: the only page allowed to sign staff in.
  DASHBOARD_ORIGIN: z.url().refine((v) => new URL(v).origin === v, 'must be an origin (no path)'),
  // Proxies whose X-Forwarded-For is believed (Express "trust proxy"), e.g. "loopback, 10.0.0.0/8": the load
  // balancer and the dashboard server. Unset = none, so a client can't fake its IP (rate limits, audit log).
  TRUST_PROXY: z.string().min(1).optional(),
  PAYMENT_WEBHOOK_SECRET: z.string().min(32),
  // Where SOS tracking links point, e.g. https://track.example.pk (the page calls GET /track/:token).
  TRACKING_BASE_URL: z.url().refine((v) => v.startsWith('https://'), 'must be https'),
  // Self-hosted routing (Valhalla) and address search (Photon), on the private network.
  VALHALLA_URL: z.url(),
  PHOTON_URL: z.url(),
  // Self-hosted LiveKit for the SOS video stream. Optional in development only (see liveKitProvider).
  LIVEKIT_URL: z.url().optional(),
  LIVEKIT_API_KEY: z.string().min(1).optional(),
  LIVEKIT_API_SECRET: z.string().min(32).optional(),
  // Play Integrity: the service-account JSON (base64) of the Cloud project linked in Play Console. Required in production.
  PLAY_INTEGRITY_CREDENTIALS: z.string().min(1).optional(),
  // Push notifications: the Firebase project's service-account JSON (base64). Required in production.
  FCM_CREDENTIALS: z.string().min(1).optional(),
  // Firebase project whose phone sign-in the app uses (POST /auth/firebase). Unset = that route answers 503.
  FIREBASE_PROJECT_ID: z.string().regex(/^[a-z][a-z0-9-]{4,29}$/, 'must be a Firebase project id').optional(),
  // The app's Android applicationId (one app; riders and drivers switch mode inside it).
  ANDROID_PACKAGE_NAME: z.string().regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/).default('pk.rideapp.ride_app'),
});

export type Config = z.infer<typeof schema>;
export const CONFIG = Symbol('CONFIG');

/** Fails startup on a missing or weak setting. Names the variables only, never their values. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // A blank line in .env (`LIVEKIT_URL=`) means unset, so optional settings can be left empty.
  const result = schema.safeParse(Object.fromEntries(Object.entries(env).filter(([, v]) => v !== '')));
  if (!result.success) {
    throw new Error(`Invalid environment: ${result.error.issues.map((i) => `${i.path.join('.')} (${i.message})`).join(', ')}`);
  }
  return result.data;
}
