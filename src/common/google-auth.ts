import { sign } from 'node:crypto';

export type ServiceAccount = { client_email: string; private_key: string; project_id?: string };

/** Reads a base64 service-account JSON from the environment. */
export const parseServiceAccount = (base64: string) =>
  JSON.parse(Buffer.from(base64, 'base64').toString('utf8')) as ServiceAccount;

/**
 * Google OAuth service-account flow: a self-signed RS256 JWT exchanged for an access token, cached until near expiry.
 * Throws on any failure; callers map that to their own "Google unavailable" error.
 */
export class GoogleAuth {
  private access?: { token: string; expiresAt: number };

  constructor(
    private readonly account: ServiceAccount,
    private readonly scope: string,
    private readonly http: typeof fetch = fetch,
  ) {}

  async accessToken() {
    if (this.access && this.access.expiresAt > Date.now() + 60_000) return this.access.token;
    const now = Math.floor(Date.now() / 1000);
    const b64 = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url');
    const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({
      iss: this.account.client_email,
      scope: this.scope,
      aud: 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600,
    })}`;
    const assertion = `${unsigned}.${sign('sha256', Buffer.from(unsigned), this.account.private_key).toString('base64url')}`;
    const res = await this.http('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`oauth token ${res.status}`);
    const json = (await res.json()) as { access_token: string; expires_in: number };
    this.access = { token: json.access_token, expiresAt: Date.now() + json.expires_in * 1000 };
    return json.access_token;
  }
}
