import type { INestApplication } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { auditLog, supportMessages } from '../src/db/schema.js';
import { RealtimeGateway } from '../src/realtime/realtime.gateway.js';
import { createTestApp, makeUser } from './test-app.js';

describe('Support chat (e2e)', () => {
  let t: Awaited<ReturnType<typeof createTestApp>>;
  let app: INestApplication;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    t = await createTestApp();
    app = t.app;
  });
  afterAll(() => app.close());

  it('a user writes; ops staff see the thread waiting, read it (audited) and reply; text stored encrypted', async () => {
    const realtime = app.get(RealtimeGateway);
    const toStaff = vi.spyOn(realtime, 'notifyStaff');
    const toUser = vi.spyOn(realtime, 'notify');
    const u = await makeUser(app, t.db);
    const ops = await makeUser(app, t.db, 'ops');
    const safety = await makeUser(app, t.db, 'safety');

    await http().post('/me/support').set('authorization', u.auth).send({ text: '' }).expect(400);
    await http().post('/me/support').set('authorization', u.auth).send({ text: 'x'.repeat(1001) }).expect(400);
    const sent = await http().post('/me/support').set('authorization', u.auth).send({ text: 'I need help with a ride.' }).expect(201);
    expect(sent.body).toMatchObject({ text: 'I need help with a ride.', fromSupport: false });
    expect(toStaff).toHaveBeenCalledWith('support.message', { userId: u.id, id: sent.body.id });
    const [row] = await t.db.select().from(supportMessages).where(eq(supportMessages.userId, u.id));
    expect(row.sealed).not.toContain('help'); // encrypted at rest

    await http().get('/admin/support').set(safety.dash).expect(403); // ops' job
    await http().get('/admin/support').set('authorization', u.auth).expect(401); // app tokens never reach staff routes
    const waiting = (await http().get('/admin/support?waiting=true').set(ops.dash).expect(200)).body;
    expect(waiting.find((th: { userId: string }) => th.userId === u.id)).toMatchObject({ phone: u.phone, waiting: true });
    expect(JSON.stringify(waiting)).not.toContain('help with'); // the list carries no text

    const thread = (await http().get(`/admin/support/${u.id}`).set(ops.dash).expect(200)).body;
    expect(thread.messages).toEqual([expect.objectContaining({ text: 'I need help with a ride.', fromSupport: false })]);
    const reply = await http().post(`/admin/support/${u.id}`).set(ops.dash).send({ text: 'Which ride? Send the date.' }).expect(201);
    expect(toUser).toHaveBeenCalledWith([u.id], 'support.reply', expect.objectContaining({ text: 'Which ride? Send the date.' }));
    expect(reply.body.fromSupport).toBe(true);
    const audits = await t.db.select().from(auditLog).where(eq(auditLog.target, `user:${u.id}`));
    expect(audits.map((a) => a.action).sort()).toEqual(['support.replied', 'support.viewed']);

    const mine = (await http().get('/me/support').set('authorization', u.auth).expect(200)).body;
    expect(mine.map((m: { fromSupport: boolean }) => m.fromSupport)).toEqual([false, true]);
    expect(JSON.stringify(mine)).not.toContain(ops.id); // which staff member answered stays internal
    const answered = (await http().get('/admin/support?waiting=false').set(ops.dash).expect(200)).body;
    expect(answered.some((th: { userId: string }) => th.userId === u.id)).toBe(true);

    await http().get(`/admin/support/${ops.id}`).set(ops.dash).expect(403); // never your own thread
  });
});
