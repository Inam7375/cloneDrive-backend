import type { INestApplication } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { driverApplications, users } from '../src/db/schema.js';
import { RealtimeGateway } from '../src/realtime/realtime.gateway.js';
import { createTestApp, deviceOk, fakeValhalla, makeDriver, makeUser, TEST_JPEG } from './test-app.js';

const PICKUP = { lat: 33.7213, lng: 73.0571, address: 'F-7/2, Islamabad' };
const DROPOFF = { lat: 33.6938, lng: 73.0652, address: 'Blue Area, Islamabad' };
const NEAR = { lat: 33.735, lng: 73.06 };
const BIKE = { vehicleType: 'bike', plate: 'RIR-77', make: 'Honda', model: 'CD 70', color: 'Red', year: 2022 };

// Fake Valhalla: suggested car fare 540, allowed 380-810.
describe('Flutter audit: vehicles, ignore, open request, fare band, own rating, live location (e2e)', () => {
  let t: Awaited<ReturnType<typeof createTestApp>>;
  let app: INestApplication;
  const http = () => request(app.getHttpServer());

  const online = (d: { auth: string; id: string }) =>
    http().put('/driver/location').set('authorization', d.auth).send({ ...NEAR, online: true, integrityToken: deviceOk(app, d) });
  const newRide = async (auth: string) =>
    (await http().post('/rides').set('authorization', auth).send({ vehicleType: 'car', pickup: PICKUP, dropoff: DROPOFF, offeredFare: 500 }).expect(201))
      .body.id as string;

  beforeAll(async () => {
    fakeValhalla();
    t = await createTestApp();
    app = t.app;
  });
  afterAll(() => app.close());

  it('approving a driver makes the application vehicle their first, active vehicle', async () => {
    const staff = await makeUser(app, t.db, 'ops');
    const d = await makeUser(app, t.db);
    await http()
      .put('/driver/application')
      .set('authorization', d.auth)
      .send({ vehicleType: 'car', fullName: 'Ali Raza', gender: 'male', cnic: '12345-1234567-1', licenseNumber: 'L-1', vehiclePlate: 'lea 1234', vehicleMake: 'Suzuki', vehicleModel: 'Cultus', vehicleColor: 'White', vehicleYear: 2020, recordingConsent: true })
      .expect(200);
    for (const type of ['cnic_front', 'cnic_back', 'selfie', 'driving_license', 'vehicle_registration', 'vehicle_photo'])
      await http().put(`/driver/application/documents/${type}`).set('authorization', d.auth).attach('file', TEST_JPEG, 'x.jpg').expect(200);
    await http().post('/driver/application/submit').set('authorization', d.auth).expect(200);
    await http().post(`/admin/driver-applications/${d.id}/approve`).set(staff.dash).expect(200);

    const { body } = await http().get('/driver/vehicles').set('authorization', d.auth).expect(200);
    expect(body.vehicles).toHaveLength(1);
    expect(body.vehicles[0]).toMatchObject({ status: 'approved', vehicleType: 'car', plate: 'LEA 1234', selected: true, missingDocuments: [] });
    expect(body.activeVehicleId).toBe(body.vehicles[0].id);
  });

  it('extra vehicle: add, upload, submit, staff approve, pick it; locked once online', async () => {
    const staff = await makeUser(app, t.db, 'ops');
    const d = await makeDriver(app, t.db);
    const pushes = vi.spyOn(app.get(RealtimeGateway), 'notify');

    const outsider = await makeUser(app, t.db);
    await http().post('/driver/vehicles').set('authorization', outsider.auth).send(BIKE).expect(403);

    const id = (await http().post('/driver/vehicles').set('authorization', d.auth).send(BIKE).expect(201)).body.id as string;
    await http().post('/driver/vehicles').set('authorization', d.auth).send(BIKE).expect(409); // same plate
    await http().post(`/driver/vehicles/${id}/submit`).set('authorization', d.auth).expect(400); // documents missing
    await http().put(`/driver/vehicles/${id}/documents/vehicle_registration`).set('authorization', outsider.auth).attach('file', TEST_JPEG, 'x.jpg').expect(404);
    await http().put(`/driver/vehicles/${id}/documents/cnic_front`).set('authorization', d.auth).attach('file', TEST_JPEG, 'x.jpg').expect(400);
    for (const type of ['vehicle_registration', 'vehicle_photo'])
      await http().put(`/driver/vehicles/${id}/documents/${type}`).set('authorization', d.auth).attach('file', TEST_JPEG, 'x.jpg').expect(200);
    await http().post(`/driver/vehicles/${id}/submit`).set('authorization', d.auth).expect(200);
    await http().put(`/driver/vehicles/${id}`).set('authorization', d.auth).send(BIKE).expect(409); // under review
    await http().put('/driver/active-vehicle').set('authorization', d.auth).send({ vehicleId: id }).expect(404); // not approved yet

    expect((await http().get('/admin/vehicles').set(staff.dash).expect(200)).body.map((v: { id: string }) => v.id)).toContain(id);
    const review = (await http().get(`/admin/vehicles/${id}`).set(staff.dash).expect(200)).body;
    expect(review.documents).toHaveLength(2);
    expect(review.documents[0].url).toBeTruthy();
    await http().post(`/admin/vehicles/${id}/approve`).set(staff.dash).expect(200);
    expect(pushes).toHaveBeenCalledWith([d.id], 'driver.vehicle', expect.objectContaining({ id, status: 'approved' }));

    const picked = (await http().put('/driver/active-vehicle').set('authorization', d.auth).send({ vehicleId: id }).expect(200)).body;
    expect(picked.activeVehicleId).toBe(id);
    const [app1] = await t.db.select().from(driverApplications).where(eq(driverApplications.userId, d.id));
    expect(app1).toMatchObject({ vehicleType: 'bike', vehiclePlate: 'RIR-77', vehicleMake: 'Honda' });

    // Going online starts the shift: the vehicle can't change until 04:00.
    await online(d).expect(200);
    await http().put('/driver/location').set('authorization', d.auth).send({ ...NEAR, online: false }).expect(200);
    const second = (await http().post('/driver/vehicles').set('authorization', d.auth).send({ ...BIKE, plate: 'RIR-78' }).expect(201)).body.id;
    await t.db.update(driverApplications).set({ activeVehicleId: second }).where(eq(driverApplications.userId, d.id)); // pretend it was active
    const locked = await http().put('/driver/active-vehicle').set('authorization', d.auth).send({ vehicleId: id });
    expect(locked.status).toBe(409);
    expect((await http().get('/driver/vehicles').set('authorization', d.auth).expect(200)).body.lockedUntil).toBeTruthy();
  });

  it('a driver can have at most 4 vehicles', async () => {
    const d = await makeDriver(app, t.db);
    for (let i = 0; i < 4; i++) await http().post('/driver/vehicles').set('authorization', d.auth).send({ ...BIKE, plate: `ABC-${i}` }).expect(201);
    await http().post('/driver/vehicles').set('authorization', d.auth).send({ ...BIKE, plate: 'ABC-9' }).expect(409);
  });

  it('ignore hides a request from that driver only', async () => {
    const [d1, d2] = [await makeDriver(app, t.db), await makeDriver(app, t.db)];
    await online(d1).expect(200);
    await online(d2).expect(200);
    const r = await makeUser(app, t.db);
    const id = await newRide(r.auth);
    await http().post(`/driver/ride-requests/${id}/ignore`).set('authorization', d1.auth).expect(204);
    const ids = async (auth: string) => ((await http().get('/driver/ride-requests').set('authorization', auth).expect(200)).body as { id: string }[]).map((x) => x.id);
    expect(await ids(d1.auth)).not.toContain(id);
    expect(await ids(d2.auth)).toContain(id);
    await http().post(`/driver/ride-requests/${id}/offers`).set('authorization', d1.auth).send({ amount: 500 }).expect(404);
  });

  it('GET /rides/current restores the open request with its fare band', async () => {
    const r = await makeUser(app, t.db);
    await http().get('/rides/current').set('authorization', r.auth).expect(404);
    const id = await newRide(r.auth);
    const { body } = await http().get('/rides/current').set('authorization', r.auth).expect(200);
    expect(body).toMatchObject({ id, suggestedFare: 540, minFare: 380, maxFare: 810, fareOptions: expect.any(Array), offers: [] });
    expect((await http().get(`/rides/${id}`).set('authorization', r.auth).expect(200)).body).toMatchObject({ minFare: 380, maxFare: 810 });
  });

  it('live trip location, rider first name on the trip, and GET /me/rating', async () => {
    const notify = vi.spyOn(app.get(RealtimeGateway), 'notify');
    const d = await makeDriver(app, t.db);
    await online(d).expect(200);
    const r = await makeUser(app, t.db);
    await t.db.update(users).set({ name: 'Sara Khan' }).where(eq(users.id, r.id));
    const id = await newRide(r.auth);
    const offer = (await http().post(`/driver/ride-requests/${id}/offers`).set('authorization', d.auth).send({ amount: 500 }).expect(200)).body;
    const trip = (await http().post(`/rides/${id}/offers/${offer.id}/accept`).set('authorization', r.auth).expect(200)).body;

    await http().put('/driver/location').set('authorization', d.auth).send({ lat: 33.73, lng: 73.058, online: true }).expect(200);
    expect(notify).toHaveBeenCalledWith([r.id], 'trip.location', expect.objectContaining({ tripId: trip.id, lat: 33.73, lng: 73.058 }));

    const driverView = (await http().get('/trips/current').set('authorization', d.auth).expect(200)).body;
    expect(JSON.stringify(driverView)).toContain('"firstName":"Sara"');
    expect(JSON.stringify(driverView)).not.toContain('Khan');

    const mine = (await http().get('/me/rating').set('authorization', r.auth).expect(200)).body;
    expect(mine).toEqual({ asRider: { average: null, count: 0, cancelRate: null }, asDriver: { average: null, count: 0, cancelRate: null } });
  });
});
