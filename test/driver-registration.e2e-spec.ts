import type { INestApplication } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import request from 'supertest';
import { auditLog, DOCUMENT_TYPES } from '../src/db/schema.js';
import { createTestApp, makeUser, TEST_JPEG } from './test-app.js';

const JPEG = TEST_JPEG;
const CNIC = '61101-1234567-1';
const details = (overrides: Record<string, unknown> = {}) => ({
  vehicleType: 'car',
  fullName: 'Ali Khan',
  gender: 'male',
  cnic: CNIC,
  licenseNumber: 'ISB-123456',
  vehiclePlate: 'abc-123',
  vehicleMake: 'Suzuki',
  vehicleModel: 'Alto',
  vehicleColor: 'White',
  vehicleYear: 2020,
  recordingConsent: true,
  ...overrides,
});

describe('Driver registration (e2e)', () => {
  let app: INestApplication;
  let db: Awaited<ReturnType<typeof createTestApp>>['db'];
  let stored: Map<string, Buffer>;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    ({ app, db, stored } = await createTestApp());
  });

  afterAll(() => app.close());

  const newUser = (role?: 'user' | 'ops' | 'admin') => makeUser(app, db, role);

  const uploadAll = async (auth: string) => {
    for (const type of DOCUMENT_TYPES) {
      await http().put(`/driver/application/documents/${type}`).set('authorization', auth).attach('file', JPEG, 'x.jpg').expect(200);
    }
  };

  it('requires a valid token', async () => {
    await http().get('/driver/application').expect(401);
    await http().get('/driver/application').set('authorization', 'Bearer not-a-jwt').expect(401);
    await http().get('/health').expect(200);
  });

  it('validates details strictly', async () => {
    const { auth } = await newUser();
    await http().put('/driver/application').set('authorization', auth).send(details({ cnic: '123' })).expect(400);
    await http().put('/driver/application').set('authorization', auth).send(details({ recordingConsent: false })).expect(400);
    await http().put('/driver/application').set('authorization', auth).send(details({ status: 'approved' })).expect(400);
  });

  it('runs the full flow: details, documents, submit, staff review, approve', async () => {
    const driver = await newUser();
    const staff = await newUser('ops');

    const saved = await http().put('/driver/application').set('authorization', driver.auth).send(details()).expect(200);
    expect(saved.body).toMatchObject({ status: 'draft', vehiclePlate: 'ABC-123', cnicMasked: '*********5671' });
    expect(JSON.stringify(saved.body)).not.toMatch(/6110112345671|cnicEncrypted|cnicHash/);

    await http().post('/driver/application/submit').set('authorization', driver.auth).expect(400); // documents missing

    await http()
      .put('/driver/application/documents/selfie')
      .set('authorization', driver.auth)
      .attach('file', Buffer.from('<script>alert(1)</script>'), 'x.jpg')
      .expect(415);
    await http().put('/driver/application/documents/passport').set('authorization', driver.auth).attach('file', JPEG, 'x.jpg').expect(400);
    await uploadAll(driver.auth);
    expect(stored.get(`drivers/${driver.id}/selfie`)).toEqual(JPEG);

    await http().post('/driver/application/submit').set('authorization', driver.auth).expect(200);
    await http().put('/driver/application').set('authorization', driver.auth).send(details()).expect(409); // locked under review
    await http().put('/driver/application/documents/selfie').set('authorization', driver.auth).attach('file', JPEG, 'x.jpg').expect(409);

    // A driver cannot reach staff routes.
    await http().get('/admin/driver-applications').set('authorization', driver.auth).expect(401); // app tokens never reach staff routes

    const queue = await http().get('/admin/driver-applications').set(staff.dash).expect(200);
    expect(queue.body.map((a: { userId: string }) => a.userId)).toContain(driver.id);

    const review = await http().get(`/admin/driver-applications/${driver.id}`).set(staff.dash).expect(200);
    expect(review.body.cnic).toBe('6110112345671');
    expect(review.body.documents).toHaveLength(DOCUMENT_TYPES.length);
    expect(review.body.documents[0].url).toMatch(/^https:\/\/r2\.test\/drivers\//);

    await http().post(`/admin/driver-applications/${driver.id}/approve`).set(staff.dash).expect(200);
    await http().post(`/admin/driver-applications/${driver.id}/approve`).set(staff.dash).expect(409);

    const me = await http().get('/driver/application').set('authorization', driver.auth).expect(200);
    expect(me.body.application.status).toBe('approved');
    expect(me.body.missingDocuments).toEqual([]);

    const actions = (await db.select().from(auditLog)).filter((a) => a.target === `driver:${driver.id}`).map((a) => a.action);
    expect(actions).toEqual(['driver_application.view', 'driver_application.approved']);
  });

  it('rejects a duplicate CNIC from another account', async () => {
    const first = await newUser();
    const second = await newUser();
    await http().put('/driver/application').set('authorization', first.auth).send(details({ cnic: '3520212345678' })).expect(200);
    await http().put('/driver/application').set('authorization', second.auth).send(details({ cnic: '35202-1234567-8' })).expect(409);
  });

  it('lets a rejected driver fix and resubmit, and blocks self-review', async () => {
    const driver = await newUser('ops'); // staff member who also drives
    const staff = await newUser('admin');
    await http().put('/driver/application').set('authorization', driver.auth).send(details({ cnic: '1730112345671' })).expect(200);
    await uploadAll(driver.auth);
    await http().post('/driver/application/submit').set('authorization', driver.auth).expect(200);

    await http().post(`/admin/driver-applications/${driver.id}/approve`).set(driver.dash).expect(403);
    await http().post(`/admin/driver-applications/${driver.id}/reject`).set(staff.dash).send({ reason: 'x' }).expect(400);
    const reject = (body: object) => http().post(`/admin/driver-applications/${driver.id}/reject`).set(staff.dash).send(body);
    await reject({ reason: 'Licence photo is blurry', documents: ['passport'] }).expect(400);
    await reject({ reason: 'Licence photo is blurry', documents: ['driving_license', 'driving_license'] }).expect(400);
    await reject({ reason: 'Licence photo is blurry', documents: ['driving_license'] }).expect(200);
    const flagged = await http().get('/driver/application').set('authorization', driver.auth).expect(200);
    expect(flagged.body.application).toMatchObject({ status: 'rejected', rejectedDocuments: ['driving_license'] });

    const fixed = await http().put('/driver/application').set('authorization', driver.auth).send(details({ cnic: '1730112345671' })).expect(200);
    expect(fixed.body).toMatchObject({ status: 'draft', rejectionReason: null, rejectedDocuments: ['driving_license'] }); // flags stay while fixing
    await http().post('/driver/application/submit').set('authorization', driver.auth).expect(200);
    const resubmitted = await http().get('/driver/application').set('authorization', driver.auth).expect(200);
    expect(resubmitted.body.application.rejectedDocuments).toBeNull();
  });

  it('the police character certificate is optional', async () => {
    const u = await newUser();
    await http().put('/driver/application').set('authorization', u.auth).send(details({ cnic: '1730199999991' })).expect(200);
    for (const type of DOCUMENT_TYPES.filter((d) => d !== 'police_certificate'))
      await http().put(`/driver/application/documents/${type}`).set('authorization', u.auth).attach('file', JPEG, 'x.jpg').expect(200);
    expect((await http().get('/driver/application').set('authorization', u.auth).expect(200)).body.missingDocuments).toEqual([]);
    await http().post('/driver/application/submit').set('authorization', u.auth).expect(200);
  });

  it('keeps the audit log append-only', async () => {
    const { id } = await newUser('admin');
    await db.insert(auditLog).values({ actorId: id, action: 'test', target: 'test' }); // row triggers need a row
    await expect(db.execute(sql`UPDATE audit_log SET action = 'x'`)).rejects.toThrow();
    await expect(db.execute(sql`DELETE FROM audit_log`)).rejects.toThrow();
  });
});
