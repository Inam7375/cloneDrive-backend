import { generateKeyPairSync } from 'node:crypto';
import { FcmPushSender } from './push.js';

const account = {
  client_email: 'push@proj.iam.gserviceaccount.com',
  private_key: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  project_id: 'ride-proj',
};

function fakeFcm(status: number) {
  const calls: { url: string; init: RequestInit }[] = [];
  const http = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (url.includes('oauth2')) return Response.json({ access_token: 'ya29.test', expires_in: 3600 });
    return new Response('{}', { status });
  }) as typeof fetch;
  return { calls, sender: new FcmPushSender(account, http) };
}

describe('FcmPushSender', () => {
  it('posts an FCM v1 message as the service account', async () => {
    const { calls, sender } = fakeFcm(200);
    expect(await sender.send('tok', { title: 'T', body: 'B', event: 'ride.offer', ttlSeconds: 60 })).toBe('sent');
    expect(new URLSearchParams(calls[0].init.body as URLSearchParams).get('assertion')).toBeTruthy();
    expect(calls[1].url).toBe('https://fcm.googleapis.com/v1/projects/ride-proj/messages:send');
    expect((calls[1].init.headers as Record<string, string>).authorization).toBe('Bearer ya29.test');
    expect(JSON.parse(calls[1].init.body as string)).toEqual({
      message: {
        fid: 'tok',
        notification: { title: 'T', body: 'B' },
        data: { event: 'ride.offer' },
        android: { priority: 'high', ttl: '60s' },
      },
    });
  });

  it('ride requests go on the loud channel the app creates', async () => {
    const { calls, sender } = fakeFcm(200);
    await sender.send('tok', { title: 'T', body: 'B', event: 'ride.requested', ttlSeconds: 60, channel: 'ride_requests' });
    expect(JSON.parse(calls[1].init.body as string).message.android).toEqual({
      priority: 'high',
      ttl: '60s',
      notification: { channel_id: 'ride_requests' },
    });
  });

  it('a dead token is stale; an FCM outage throws', async () => {
    expect(await fakeFcm(404).sender.send('t', { title: '', body: '', event: 'e' })).toBe('stale');
    await expect(fakeFcm(503).sender.send('t', { title: '', body: '', event: 'e' })).rejects.toThrow('fcm send 503');
  });
});
