import type { INestApplication } from '@nestjs/common';
import { SessionService } from '@nestjs/authentication';
import { eq } from 'drizzle-orm';
import { users } from '../src/db/schema.js';
import { RealtimeGateway } from '../src/realtime/realtime.gateway.js';
import { SosService } from '../src/sos/sos.service.js';
import { createTestApp, makeUser } from './test-app.js';

/** Reads Server-Sent Events from a live response until `until` returns true (or 5 s pass). */
async function readEvents(res: Response, until: (events: { type: string; data: string }[]) => boolean) {
  const reader = res.body!.getReader();
  const events: { type: string; data: string }[] = [];
  let buf = '';
  const deadline = Date.now() + 5000;
  while (!until(events) && Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += new TextDecoder().decode(value);
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const type = /^event: (.*)$/m.exec(block)?.[1] ?? 'message';
      const data = /^data: (.*)$/m.exec(block)?.[1] ?? '';
      events.push({ type, data });
    }
  }
  await reader.cancel();
  return events;
}

describe('Live SOS events for the dashboard (e2e)', () => {
  let t: Awaited<ReturnType<typeof createTestApp>>;
  let app: INestApplication;
  let base: string;

  beforeAll(async () => {
    t = await createTestApp();
    app = t.app;
    await app.listen(0);
    base = await app.getUrl();
  });
  afterAll(() => app.close());

  it('safety staff get SOS events as they happen; others are refused', async () => {
    const agent = await makeUser(app, t.db, 'safety');
    const ops = await makeUser(app, t.db, 'ops');
    expect((await fetch(`${base}/admin/sos/events`, { headers: ops.dash })).status).toBe(403);
    expect((await fetch(`${base}/admin/sos/events`, { headers: { authorization: agent.auth } })).status).toBe(401);

    const res = await fetch(`${base}/admin/sos/events`, { headers: agent.dash });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const gateway = app.get(RealtimeGateway);
    setTimeout(() => {
      gateway.notifyStaff('report.created', { id: 'not-for-this-stream' });
      gateway.notifyStaff('sos.opened', { id: 'inc-1' });
    }, 100);
    const events = await readEvents(res, (e) => e.some((x) => x.type === 'sos.opened'));
    expect(events.map((e) => e.type)).toEqual(['ready', 'sos.opened']);
    expect(JSON.parse(events[1].data)).toEqual({ id: 'inc-1' });
  });

  it('the stream ends once the session is gone or the role is lost (checked every 30 s)', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const agent = await makeUser(app, t.db, 'safety');
      const sessions = app.get(SessionService);
      const { session } = await sessions.create(agent.id, { mfa: 'verified' });
      let ended = 0;
      const sub = app.get(SosService).staffStream(session).subscribe({ complete: () => ended++ });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(ended).toBe(0); // still valid

      await t.db.update(users).set({ role: 'ops' }).where(eq(users.id, agent.id));
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.waitFor(() => expect(ended).toBe(1));
      sub.unsubscribe();

      await t.db.update(users).set({ role: 'safety' }).where(eq(users.id, agent.id));
      const second = await sessions.create(agent.id, { mfa: 'verified' });
      let ended2 = 0;
      const sub2 = app.get(SosService).staffStream(second.session).subscribe({ complete: () => ended2++ });
      await sessions.revokeAll(agent.id); // signed out everywhere
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.waitFor(() => expect(ended2).toBe(1));
      sub2.unsubscribe();
    } finally {
      vi.useRealTimers();
    }
  });
});
