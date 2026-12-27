import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { createTestApp, deviceOk, fakeValhalla, makeDriver, makeUser, TEST_JPEG } from './test-app.js';

const PICKUP = { lat: 33.7213, lng: 73.0571, address: 'F-7/2, Islamabad' };
const DROPOFF = { lat: 33.6938, lng: 73.0652, address: 'Blue Area, Islamabad' };
const NEAR = { lat: 33.735, lng: 73.06 };
const DOCS = ['cnic_front', 'cnic_back', 'selfie', 'driving_license', 'vehicle_registration', 'vehicle_photo'];

describe('Dashboard: application hold, staff documents, trip KPIs (e2e)', () => {
  let t: Awaited<ReturnType<typeof createTestApp>>;
  let app: INestApplication;
  const http = () => request(app.getHttpServer());
  type U = { auth: string; id: string; phone: string };

  const submitted = async (name: string) => {
    const d = await makeUser(app, t.db);
    await http()
      .put('/driver/application')
      .set('authorization', d.auth)
      .send({ vehicleType: 'car', fullName: name, gender: 'male', cnic: `${String(Date.now()).slice(-5)}-1234567-1`, licenseNumber: 'L-1', vehiclePlate: 'ICT 77', vehicleMake: 'Suzuki', vehicleModel: 'Alto', vehicleColor: 'White', vehicleYear: 2020, recordingConsent: true })
      .expect(200);
    for (const type of DOCS) await http().put(`/driver/application/documents/${type}`).set('authorization', d.auth).attach('file', TEST_JPEG, 'x.jpg').expect(200);
    await http().post('/driver/application/submit').set('authorization', d.auth).expect(200);
    return d;
  };
  const finishedTrip = async (r: U, d: U, fare: number) => {
    await http().put('/driver/location').set('authorization', d.auth).send({ ...NEAR, online: true, integrityToken: deviceOk(app, d) }).expect(200);
    const id = (await http().post('/rides').set('authorization', r.auth).send({ vehicleType: 'car', pickup: PICKUP, dropoff: DROPOFF, offeredFare: 500 }).expect(201)).body.id;
    const offer = (await http().post(`/driver/ride-requests/${id}/offers`).set('authorization', d.auth).send({ amount: fare }).expect(200)).body;
    const trip = (await http().post(`/rides/${id}/offers/${offer.id}/accept`).set('authorization', r.auth).expect(200)).body;
    for (const step of ['arrive', 'start', 'complete']) await http().post(`/trips/${trip.id}/${step}`).set('authorization', d.auth).expect(200);
    return trip.id as string;
  };

  beforeAll(async () => {
    fakeValhalla();
    t = await createTestApp();
    app = t.app;
  });
  afterAll(() => app.close());

  it('hold with a staff note, driver still sees submitted, resume or decide from hold', async () => {
    const staff = await makeUser(app, t.db, 'ops');
    const d = await submitted('Hamza Holdtest');
    const base = `/admin/driver-applications/${d.id}`;

    await http().post(`${base}/hold`).set(staff.dash).send({ note: 'no' }).expect(400);
    expect((await http().post(`${base}/hold`).set(staff.dash).send({ note: 'Calling to check plate' }).expect(200)).body).toEqual({ userId: d.id, status: 'on_hold' });
    const mine = (await http().get('/driver/application').set('authorization', d.auth).expect(200)).body.application;
    expect(mine.status).toBe('submitted');
    expect(mine).not.toHaveProperty('holdNote');
    await http().put('/driver/application/documents/selfie').set('authorization', d.auth).attach('file', TEST_JPEG, 'x.jpg').expect(409); // driver can't edit

    expect((await http().get(base).set(staff.dash).expect(200)).body).toMatchObject({ status: 'on_hold', holdNote: 'Calling to check plate' });
    const counts = (await http().get('/admin/driver-applications/counts').set(staff.dash).expect(200)).body;
    expect(counts.on_hold).toBeGreaterThanOrEqual(1);
    const found = (await http().get('/admin/driver-applications?status=on_hold&search=holdtest').set(staff.dash).expect(200)).body;
    expect(found.map((r: { userId: string }) => r.userId)).toEqual([d.id]);
    expect(found[0]).toMatchObject({ phone: expect.stringMatching(/^\+92/), vehiclePlate: 'ICT 77' });

    // Staff replace a document while under review (audit-logged); not after approval.
    await http().put(`${base}/documents/selfie`).set(staff.dash).attach('file', TEST_JPEG, 'y.jpg').expect(200);
    await http().post(`${base}/resume`).set(staff.dash).expect(200);
    await http().post(`${base}/resume`).set(staff.dash).expect(409);
    await http().post(`${base}/hold`).set(staff.dash).send({ note: 'Second look needed' }).expect(200);
    await http().post(`${base}/approve`).set(staff.dash).expect(200); // straight from hold
    await http().put(`${base}/documents/selfie`).set(staff.dash).attach('file', TEST_JPEG, 'y.jpg').expect(409);
    await http().post(`${base}/hold`).set(staff.dash).send({ note: 'Too late now' }).expect(409);
  });

  it('trip list filters and KPIs: ride value, our fee, cancel rate', async () => {
    const staff = await makeUser(app, t.db, 'ops');
    const d = await makeDriver(app, t.db);
    const r = await makeUser(app, t.db);
    const today = new Date(Date.now() + 5 * 3_600_000).toISOString().slice(0, 10);
    await finishedTrip(r, d, 500);
    await finishedTrip(r, d, 600);

    const q = `phone=${encodeURIComponent(d.phone)}&from=${today}&to=${today}`;
    const rows = (await http().get(`/admin/trips?${q}&vehicleType=car`).set(staff.dash).expect(200)).body;
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ fare: 600, offeredFare: 500, vehicleType: 'car', status: 'completed', stars: null });
    expect((await http().get(`/admin/trips?${q}&vehicleType=bike`).set(staff.dash).expect(200)).body).toEqual([]);

    // 8% of 500 + 8% of 600 = 40 + 48, under the car's 400 cap.
    expect((await http().get(`/admin/trips/summary?${q}`).set(staff.dash).expect(200)).body).toEqual({
      total: 2, completed: 2, cancelled: 0, active: 0, rideValue: 1100, fees: 88, averageFare: 550, cancelRate: 0, pages: 1,
    });
    expect((await http().get('/admin/trips/summary?phone=03009999999').set(staff.dash).expect(200)).body.total).toBe(0);
    await http().get('/admin/trips/summary?vehicleType=jet').set(staff.dash).expect(400);
    await http().get('/admin/trips/summary').set('authorization', r.auth).expect(401);
  });
});
