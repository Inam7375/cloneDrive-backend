# Backend

NestJS 12 (TypeScript, ESM). PostgreSQL via Drizzle. Tests run on Vitest with PGlite (real Postgres in-process, no server needed).

See `../TECHNICAL_SPEC_v1.0.md`. Will become its own GitHub repo.

## Run

```
npm install
cp .env.example .env        # fill in secrets
npx drizzle-kit migrate     # release step: apply migrations
npm run start:dev
```

## Test

```
npm test            # unit
npm run test:e2e    # full API flows against PGlite with the real migrations
```

After a schema change in `src/db/schema.ts`: `npx drizzle-kit generate --name=<what changed>`, read the SQL, commit it.

## Device integrity (spec §6)

- Root, emulator and modified-app detection is Google's Play Integrity verdict, checked on the server. A check on the phone alone can be faked.
- `POST /auth/otp/request` returns `integrityNonce`; the app sends `integrityToken` with `otp/verify`. Sign-in is never blocked: the answer carries `deviceCheck: passed | failed | unavailable` and the app warns the user.
- Drivers: `GET /driver/integrity-nonce`, then `integrityToken` in `PUT /driver/location` when going from offline to online (not on every heartbeat). Failed: 403. No token: 403 asking to go online again. Google unreachable: 503 (fails closed).
- Passing means: Google decoded it, our package name (`ANDROID_PACKAGE_NAME`; one app, riders and drivers switch mode in it), the nonce we signed for this login or driver and under 5 minutes old, `PLAY_RECOGNIZED` app, `MEETS_DEVICE_INTEGRITY`. Nonces are HMAC-signed, so no table is needed.
- Fake GPS (spec §6: block the driver, flag the account): `PUT /driver/location` carries `mocked`. `online: true` with `mocked: true` takes the driver offline, answers 403, stores the faked position in `fake_gps_flags` (at most once a minute), and emits `driver.fake_gps` to staff. Staff review (`GET /admin/driver-applications/:id`) shows `fakeGpsLast30Days`. It's checked before Play Integrity, so it costs no quota. No automatic suspension yet.
- Quota: Google allows 10,000 checks a day by default; raise it in Play Console before launch.

## Push notifications (`src/push`)

- The app registers its Firebase Installation ID with `PUT /me/push-token {token}` and removes it with `DELETE /me/push-token` before signing out (owner only). A token moves to whoever registers it last; a user keeps their 5 newest phones.
- Every `RealtimeGateway.notify` also sends a phone notification for these events: `ride.requested`, `ride.offer` (both expire after 60 s), `ride.accepted`, `trip.updated` (arrived / cancelled only), `sos.started`, `driver.suspended`, `fees.unpaid`, `fees.paid`, plus `driver.approved` / `driver.rejected`. Text lives in `MESSAGES` in `push.ts`. `ride.requested` goes on the app's loud `ride_requests` Android channel.
- Lock-screen text has no addresses, names or phone numbers. Sending never blocks or fails the request that caused it. Tokens FCM says are dead (404/400) are deleted.

## Modules

| Module | Status |
|---|---|
| OTP sign-in + refresh tokens + sessions (`src/auth`) | done (SMS provider not wired yet) |
| Driver registration (`src/drivers`) | done |
| Device integrity: Play Integrity at sign-in and going online (`src/integrity`) | done (needs the Play Console + Cloud service account) |
| Push notifications: FCM to the phone when the app is closed (`src/push`) | done (needs the Firebase project + service account) |
| Rides: requests, fare offers, matching, trips, live updates (`src/rides`, `src/realtime`) | done |
| Daily fee: bills, alerts, 7-day block, payment webhook (`src/fees`) | done (payment partner not wired yet) |
| Emergency SOS: incidents, live video, recordings, trusted contacts, safety desk (`src/sos`) | done (needs a LiveKit server) |
| Navigation: routes, fare suggestion, address search, landmarks (`src/navigation`) | done (needs Valhalla + Photon servers) |

### Navigation (`src/navigation`)

- The app draws the map itself (MapLibre + Protomaps PMTiles from R2/CDN, no backend). Snapping to the road, progress, spoken instructions and re-routing run in the app; to re-route it calls `POST /routes` again.
- The backend proxies the private Valhalla and Photon servers: only signed-in users, only points in or near Islamabad/Rawalpindi (about 25 km of padding), 5 s timeout. Their errors become 422 (no route) or 503 (down), never raw.
- Suggested fare = base + per km + per minute, rounded to 10 PKR, never below the minimum. Rates live in `fare_config` (seeded placeholders: car 100 + 45/km + 5/min, min 200; bike 40 + 22/km + 2/min, min 100). Only a suggestion: the rider still proposes the fare.
- Search shows our own landmarks first (nearest first), then Photon results limited to the service area.

| Method | Path | Who | What |
|---|---|---|---|
| POST | `/routes` | any user | `{ from, to, vehicleType }`: `distanceKm`, `durationSec`, `shape` (polyline6), `maneuvers` (Valhalla `type` for the app's Urdu phrases, English `instruction`) |
| POST | `/fares/estimate` | any user | `{ pickup, dropoff, vehicleType }`: `distanceKm`, `durationMin`, `suggestedFare`, `shape` |
| GET | `/places/search?q=&lat=&lng=` | any user | Up to 10 places |
| GET | `/places/reverse?lat=&lng=` | any user | The address under a pin |
| GET / POST | `/admin/landmarks` | ops/admin | List / add `{ name, lat, lng }` (audit-logged) |
| DELETE | `/admin/landmarks/:id` | ops/admin | Remove (audit-logged) |

### Emergency SOS (`src/sos`)

- Rider or driver presses SOS on an active trip. One live incident per trip; pressing again returns it.
- On trigger: `sos.opened` to every connected staff socket (the dashboard alert list), `sos.started` to both phones. The driver app starts camera + mic and streams to LiveKit room `sos-<id>`; the rider app records audio.
- The rider's trusted contacts (max 3) get an SMS with `<TRACKING_BASE_URL>/t/<token>`. The page calls `GET /track/:token`: latest rider and driver positions only, no names or phones. The link stops working (410) once the incident closes.
- Every 15 s the server asks LiveKit if the driver's video is live. Missing for more than 60 s: the driver is suspended pending review and taken offline. If LiveKit is unreachable, nobody is suspended.
- Closing needs an outcome. `false_alarm` / `warning`: a suspension caused by this incident is lifted. `ban` / `police_case`: the driver stays suspended; `police_case` also puts the recordings on legal hold.
- Driver video is recorded on the server: whenever the 15 s check sees the driver's video live and no recording running, it starts a LiveKit Egress recording (`StartEgress`, participant video + audio) to `sos/<incident>/<driver>/server-<ms>.mp4` and registers it (`size_bytes` 0 = server recording). LiveKit Egress must be configured with our R2 bucket as its storage; no storage secret goes in the request.
- Rider audio and other phone recordings upload straight to R2 by a 15-minute signed URL pinned to type and size, while the incident is live or up to 10 minutes after it closes (the last chunk). They are deleted after 30 days, unless on legal hold or the incident is still open (daily job, 04:30 PKT).
- Staff never see or act on an incident where they are the rider or driver. Viewing, accepting, watching, playing a recording, and closing are all audit-logged.

| Method | Path | Who | What |
|---|---|---|---|
| GET / PUT | `/me/trusted-contacts` | any user | `{ contacts: [{ name, phone }] }`, max 3, replaces the list |
| POST | `/sos` | rider/driver of the trip | `{ tripId, lat, lng }` |
| POST | `/sos/:id/location` | rider/driver | `{ lat, lng }`; pushed to staff as `sos.location` |
| POST | `/sos/:id/stream-token` | driver | LiveKit publish-only token, 10 min |
| POST | `/sos/:id/recordings` | rider/driver | `{ contentType, sizeBytes }` (video/audio, max 200 MB): signed PUT URL |
| GET | `/track/:token` | public (link holder) | Live positions while open |
| GET | `/admin/sos?status=&page=` | ops/admin | Alert list |
| GET | `/admin/sos/:id` | ops/admin | Phones, car, location trail, recordings |
| POST | `/admin/sos/:id/accept` | ops/admin | Take the incident |
| POST | `/admin/sos/:id/watch-token` | ops/admin | LiveKit watch-only token |
| GET | `/admin/sos/:id/recordings/:recordingId/url` | ops/admin | 60 s signed link |
| POST | `/admin/sos/:id/close` | ops/admin | `{ outcome, notes }` |

### Daily fee (`src/fees`)

- Job at 04:05 PKT bills the shift that just ended (04:00 to 04:00), plus the 2 before it if missed. Re-running changes nothing.
- Earnings = completed trips' agreed fares. Tiers come from the `fee_config` table (car 180 at 1,300 / 370 at 2,500; bike 90 at 550 / 160 at 1,200). No fee, no bill.
- Each day a bill is unpaid: one SMS + `fees.unpaid` push per driver, with total, bill numbers, days left.
- A bill unpaid for 7 days blocks going online and taking offers; the job also takes the driver offline. Paying unblocks at once.

| Method | Path | Who | What |
|---|---|---|---|
| GET | `/driver/fees` | driver | Today's earnings, fee so far, next tier, unpaid bills, `blocksInDays` |
| POST | `/webhooks/payments` | payment partner | Signed: `X-Signature` = hex HMAC-SHA256 of raw body. `{ txnId, billRef, amount, paidAt }`. Exact amount only; repeats ignored |
| GET | `/admin/fee-bills?status=&page=` | ops/admin | Bills by status |
| POST | `/admin/fee-bills/:id/waive` | ops/admin | `{ reason }`. Audit-logged; never your own bill |

Not wired yet: real bill numbers (dev generator, refused in production) and the partner's real webhook format.

### Rides API (`src/rides`)

All routes need a bearer token.

| Method | Path | Who | What |
|---|---|---|---|
| POST | `/rides` | rider | `{ vehicleType, womenOnly?, pickup:{lat,lng,address}, dropoff:{...}, offeredFare }`. Islamabad/Rawalpindi only. Open 10 min. One open request at a time |
| GET | `/rides/:id` | rider | Own request with pending offers (driver first name, vehicle, plate) |
| POST | `/rides/:id/offers/:offerId/accept` | rider | Creates the trip |
| POST | `/rides/:id/cancel` | rider | While still open |
| PUT | `/driver/location` | driver | `{ lat, lng, online }`, every few seconds. Online needs an approved application |
| GET | `/driver/ride-requests` | driver | Open requests within 5 km, same vehicle type; women-only ones for women drivers only |
| POST | `/driver/ride-requests/:id/offers` | driver | `{ amount }`: same as the rider's fare to accept it, or a counter. Re-send to change it |
| GET | `/trips/current` | either | Active trip, with the driver's live location for the rider |
| POST | `/trips/:id/{arrive,start,complete}` | driver | In that order |
| POST | `/trips/:id/cancel` | either | Before the ride starts |
| POST | `/trips/:id/confirm` | rider | After completion; feeds fraud checks |

Live updates: Socket.IO at path `/realtime`, `auth: { token }`, wait for `ready`. Events: `ride.requested` (nearby drivers), `ride.offer` (rider), `ride.accepted` / `ride.closed` (drivers), `trip.updated` (both). Push only; the socket closes when the access token expires, reconnect with a fresh one.

The database enforces one open request per rider and one active trip per driver and per rider.

### Sign-in API (`src/auth`)

| Method | Path | Auth | What |
|---|---|---|---|
| POST | `/auth/otp/request` | none | `{ phone, deviceId }`. Sends a 6-digit SMS code, valid 2 min. 202 whether or not the number has an account |
| POST | `/auth/otp/verify` | none | `{ phone, code, deviceId }`. Creates the account on first sign-in. Returns `accessToken` (15 min) + `refreshToken` |
| POST | `/auth/token/refresh` | none | `{ refreshToken }`. New pair; each refresh token works once |
| POST | `/auth/logout` | none | `{ refreshToken }`. Signs this device out |
| GET | `/auth/sessions` | bearer | Signed-in devices |
| DELETE | `/auth/sessions/:sessionId` | bearer | Sign one device out |

Phone accepted as `03XXXXXXXXX`, `923XXXXXXXXX` or `+923XXXXXXXXX`; stored as `+923XXXXXXXXX`.

Security: code stored only as a keyed hash; works once, only on the device that asked, 5 guesses max; 1 code a minute and 5 an hour per number, 10 an hour per device; reusing a spent refresh token revokes that device's whole session. The dev SMS sender logs codes and refuses to start with `NODE_ENV=production`.

### Driver registration API

All routes need `Authorization: Bearer <token>`.

| Method | Path | Who | What |
|---|---|---|---|
| GET | `/driver/application` | driver | Own application (CNIC masked), uploaded and missing documents |
| PUT | `/driver/application` | driver | Create or edit details. Requires `recordingConsent: true`. Locked while submitted/approved |
| PUT | `/driver/application/documents/:type` | driver | Multipart `file`, JPEG/PNG/PDF by file signature, 5 MB max |
| POST | `/driver/application/submit` | driver | Needs all 7 documents |
| GET | `/admin/driver-applications?status=&page=` | ops/admin | Review queue, 50 per page |
| GET | `/admin/driver-applications/:userId` | ops/admin | Full record, CNIC in clear, 60 s document links. Audit-logged |
| POST | `/admin/driver-applications/:userId/approve` | ops/admin | Audit-logged. Staff cannot review themselves |
| POST | `/admin/driver-applications/:userId/reject` | ops/admin | Body `{ reason }`. Driver can fix and resubmit |

Document types: `cnic_front`, `cnic_back`, `selfie`, `driving_license`, `vehicle_registration`, `vehicle_photo`, `police_certificate`.

### Security in this module

- CNIC encrypted with AES-256-GCM; uniqueness enforced by a keyed HMAC, so one CNIC = one driver.
- User and role loaded from the DB on every request; roles are never trusted from the token.
- Strict input schemas (unknown fields rejected), file type checked from bytes, server-chosen storage keys.
- `audit_log` is append-only at the database level (trigger blocks UPDATE/DELETE/TRUNCATE).
- Helmet headers, global rate limit 100/min, uploads 20/min, no CORS.
