import { JwtService } from '@nestjs/jwt';
import type { Config } from '../config.js';
import { liveKitProvider } from './livekit.js';

const secret = 'x'.repeat(32);
const lk = liveKitProvider.useFactory({ LIVEKIT_URL: 'https://lk.test', LIVEKIT_API_KEY: 'key', LIVEKIT_API_SECRET: secret } as Config);
const decode = (t: string) => new JwtService().verify<Record<string, any>>(t, { secret });

afterEach(() => vi.unstubAllGlobals());

it('publisher tokens cannot watch, viewer tokens cannot publish', async () => {
  const pub = decode(await lk.token('sos-1', 'driver-1', 'publish'));
  expect(pub).toMatchObject({ iss: 'key', sub: 'driver-1', video: { room: 'sos-1', roomJoin: true, canPublish: true, canSubscribe: false } });
  const sub = decode(await lk.token('sos-1', 'staff:1', 'subscribe'));
  expect(sub.video).toMatchObject({ canPublish: false, canSubscribe: true });
  expect(sub.exp - sub.iat).toBe(600);
});

it('starts a participant recording with a record-only admin token', async () => {
  const fetch = vi.fn(async (_url: URL, _init: RequestInit) => new Response('{}', { status: 200 }));
  vi.stubGlobal('fetch', fetch);
  expect(await lk.startRecording('sos-1', 'd', 'sos/1/d/server-1.mp4')).toBe(true);
  const [url, init] = fetch.mock.calls[0];
  expect(String(url)).toBe('https://lk.test/twirp/livekit.Egress/StartEgress');
  expect(JSON.parse(init.body as string)).toEqual({
    room_name: 'sos-1',
    media: { participant_video: { identity: 'd' }, audio: { routes: [{ participant_identity: 'd' }] } },
    outputs: [{ file: { filepath: 'sos/1/d/server-1.mp4' } }],
  });
  const claims = decode((init.headers as Record<string, string>).authorization.slice(7));
  expect(claims.video).toEqual({ room: 'sos-1', roomRecord: true });

  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ items: [{ egress_id: 'e' }] }))));
  expect(await lk.isRecording('sos-1')).toBe(true);
  vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 500 })));
  expect(await lk.isRecording('sos-1')).toBeNull();
  expect(await lk.startRecording('sos-1', 'd', 'x')).toBe(false);
});

it('reads the driver video state from LiveKit, and says "unknown" when LiveKit fails', async () => {
  const reply = (status: number, body: object) => vi.fn(async () => new Response(JSON.stringify(body), { status }));
  vi.stubGlobal('fetch', reply(200, { participants: [{ identity: 'd', tracks: [{ type: 'VIDEO', muted: false }] }] }));
  expect(await lk.isPublishingVideo('sos-1', 'd')).toBe(true);
  vi.stubGlobal('fetch', reply(200, { participants: [{ identity: 'd', tracks: [{ type: 'VIDEO', muted: true }, { type: 'AUDIO' }] }] }));
  expect(await lk.isPublishingVideo('sos-1', 'd')).toBe(false);
  vi.stubGlobal('fetch', reply(404, {}));
  expect(await lk.isPublishingVideo('sos-1', 'd')).toBe(false);
  vi.stubGlobal('fetch', reply(503, {}));
  expect(await lk.isPublishingVideo('sos-1', 'd')).toBeNull();
});
