import { generateKeyPairSync, verify } from 'node:crypto';
import { GoogleIntegrityDecoder, IntegrityUnavailable } from './integrity.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
});
const account = {
  client_email: 'integrity@proj.iam.gserviceaccount.com',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
};

/** A fake Google: OAuth token endpoint + decodeIntegrityToken, recording every call. */
function fakeGoogle(decodeStatus = 200) {
  const calls: { url: string; init: RequestInit }[] = [];
  const http = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (url === 'https://oauth2.googleapis.com/token')
      return Response.json({ access_token: 'ya29.test', expires_in: 3600 });
    return decodeStatus === 200
      ? Response.json({
          tokenPayloadExternal: {
            deviceIntegrity: {
              deviceRecognitionVerdict: ['MEETS_DEVICE_INTEGRITY'],
            },
          },
        })
      : new Response('{}', { status: decodeStatus });
  }) as typeof fetch;
  return {
    calls,
    decoder: new GoogleIntegrityDecoder(account, http),
  };
}

describe('GoogleIntegrityDecoder', () => {
  it('signs in as the service account with a valid RS256 JWT, then decodes with the bearer token', async () => {
    const { calls, decoder } = fakeGoogle();
    const payload = await decoder.decode('tok', 'pk.rideapp.ride_app');
    expect(payload?.deviceIntegrity?.deviceRecognitionVerdict).toEqual([
      'MEETS_DEVICE_INTEGRITY',
    ]);

    const assertion = new URLSearchParams(
      calls[0].init.body as URLSearchParams,
    ).get('assertion')!;
    const [h, c, s] = assertion.split('.');
    expect(
      verify(
        'sha256',
        Buffer.from(`${h}.${c}`),
        publicKey,
        Buffer.from(s, 'base64url'),
      ),
    ).toBe(true);
    const claims = JSON.parse(Buffer.from(c, 'base64url').toString());
    expect(claims).toMatchObject({
      iss: account.client_email,
      scope: 'https://www.googleapis.com/auth/playintegrity',
      aud: 'https://oauth2.googleapis.com/token',
    });
    expect(claims.exp - claims.iat).toBe(3600);

    expect(calls[1].url).toBe(
      'https://playintegrity.googleapis.com/v1/pk.rideapp.ride_app:decodeIntegrityToken',
    );
    expect(
      (calls[1].init.headers as Record<string, string>).authorization,
    ).toBe('Bearer ya29.test');
    expect(JSON.parse(calls[1].init.body as string)).toEqual({
      integrityToken: 'tok',
    });
  });

  it('reuses the access token instead of signing in on every check', async () => {
    const { calls, decoder } = fakeGoogle();
    await decoder.decode('a', 'pk.rideapp.ride_app');
    await decoder.decode('b', 'pk.rideapp.ride_app');
    expect(calls.filter((c) => c.url.includes('oauth2')).length).toBe(1);
  });

  it('a token Google rejects is invalid (null); a Google outage is "unavailable"', async () => {
    expect(await fakeGoogle(400).decoder.decode('bad', 'pk.rideapp.ride_app')).toBeNull();
    await expect(fakeGoogle(503).decoder.decode('x', 'pk.rideapp.ride_app')).rejects.toBeInstanceOf(
      IntegrityUnavailable,
    );
    const offline = new GoogleIntegrityDecoder(
      account,
      (async () => {
        throw new TypeError('fetch failed');
      }) as typeof fetch,
    );
    await expect(offline.decode('x', 'pk.rideapp.ride_app')).rejects.toBeInstanceOf(
      IntegrityUnavailable,
    );
  });
});
