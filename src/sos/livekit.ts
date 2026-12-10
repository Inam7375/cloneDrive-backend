import { ServiceUnavailableException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { CONFIG, type Config } from '../config.js';

/** publish / subscribe: the SOS room. call: a rider-driver voice call (both ways, microphone only). */
export type StreamGrant = 'publish' | 'subscribe' | 'call';

/** The SOS video room: the driver publishes, safety agents watch. */
export abstract class LiveKit {
  abstract readonly url: string | undefined;
  /** A short-lived room token. Publishers can't subscribe and viewers can't publish. */
  abstract token(room: string, identity: string, grant: StreamGrant): Promise<string>;
  /** Is `identity` in the room with an unmuted video track? null = couldn't tell (LiveKit unreachable): never suspend on that. */
  abstract isPublishingVideo(room: string, identity: string): Promise<boolean | null>;
  /** Is a server-side recording running in the room? null = couldn't tell. */
  abstract isRecording(room: string): Promise<boolean | null>;
  /**
   * Records `identity`'s camera + mic to `filepath` in the bucket LiveKit Egress is configured with (our R2 bucket,
   * set in Egress's own config, so no storage secret travels in this request). Returns false if Egress refused.
   */
  abstract startRecording(room: string, identity: string, filepath: string): Promise<boolean>;
}

type Participant = { identity: string; tracks?: { type?: string | number; muted?: boolean }[] };

class LiveKitServer extends LiveKit {
  private readonly jwt = new JwtService();

  constructor(
    readonly url: string,
    private readonly apiKey: string,
    private readonly apiSecret: string,
  ) {
    super();
  }

  token(room: string, identity: string, grant: StreamGrant) {
    const video =
      grant === 'call'
        ? { room, roomJoin: true, canPublish: true, canSubscribe: true, canPublishSources: ['microphone'], canPublishData: false }
        : { room, roomJoin: true, canPublish: grant === 'publish', canSubscribe: grant === 'subscribe', canPublishData: false };
    return this.sign({ video, sub: identity }, '10m');
  }

  async isPublishingVideo(room: string, identity: string) {
    try {
      const res = await this.twirp('RoomService/ListParticipants', { room }, { room, roomAdmin: true });
      if (res.status === 404) return false; // no room: nobody ever joined
      if (!res.ok) return null;
      const { participants = [] } = (await res.json()) as { participants?: Participant[] };
      const me = participants.find((p) => p.identity === identity);
      return !!me?.tracks?.some((t) => (t.type === 'VIDEO' || t.type === 1) && !t.muted);
    } catch {
      return null;
    }
  }

  async isRecording(room: string) {
    try {
      const res = await this.twirp('Egress/ListEgress', { room_name: room, active: true }, { room, roomRecord: true });
      if (!res.ok) return null;
      const { items = [] } = (await res.json()) as { items?: unknown[] };
      return items.length > 0;
    } catch {
      return null;
    }
  }

  async startRecording(room: string, identity: string, filepath: string) {
    try {
      const res = await this.twirp(
        'Egress/StartEgress',
        {
          room_name: room,
          media: { participant_video: { identity }, audio: { routes: [{ participant_identity: identity }] } },
          outputs: [{ file: { filepath } }],
        },
        { room, roomRecord: true },
      );
      return res.ok;
    } catch {
      return false;
    }
  }

  private async twirp(method: string, body: object, video: object) {
    const token = await this.sign({ video }, '1m');
    return fetch(new URL(`/twirp/livekit.${method}`, this.url), {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5_000),
    });
  }

  private sign(claims: object, expiresIn: '1m' | '10m') {
    return this.jwt.signAsync({ ...claims }, { secret: this.apiSecret, issuer: this.apiKey, expiresIn, algorithm: 'HS256' });
  }
}

/** Development without LiveKit: no tokens, and the stream is never judged missing. */
class NoLiveKit extends LiveKit {
  readonly url = undefined;

  token(): Promise<string> {
    throw new ServiceUnavailableException('Live video is not configured');
  }

  async isPublishingVideo() {
    return null;
  }

  async isRecording() {
    return null;
  }

  async startRecording() {
    return false;
  }
}

export const liveKitProvider = {
  provide: LiveKit,
  inject: [CONFIG],
  useFactory: (c: Config): LiveKit => {
    if (c.LIVEKIT_URL && c.LIVEKIT_API_KEY && c.LIVEKIT_API_SECRET) return new LiveKitServer(c.LIVEKIT_URL, c.LIVEKIT_API_KEY, c.LIVEKIT_API_SECRET);
    if (process.env.NODE_ENV === 'production') throw new Error('LiveKit is not configured; the SOS video stream is required in production');
    return new NoLiveKit();
  },
};
