# Backend

NestJS 12 (TypeScript, ESM). PostgreSQL via Drizzle. Tests run on Vitest with PGlite (real Postgres in-process, no server needed).

See `../TECHNICAL_SPEC_v1.0.md`. Will become its own GitHub repo.

## Run

```
npm install
cp .env.example .env        # fill in secrets; read at start (real env vars win, blank = unset)
npx drizzle-kit migrate     # release step: apply migrations
npm run start:dev
```

### This dev machine

A separate Postgres 17 for this app (not the Windows service), on port 5433, data in `G:\tools\pgdata-ride`, database `ride`, user `app` (password in `.env`). It does not start by itself after a reboot:

```
& "C:\Program Files\PostgreSQL\17\bin\pg_ctl.exe" -D "G:\tools\pgdata-ride" -l "G:\tools\pgdata-ride\server.log" start
```

Stop it with the same command and `stop` instead of `start`. The backend listens on 3001 (`PORT` in `.env`), where the dashboard expects it.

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

## Profile (`src/users`)

- `GET /me/profile` returns `{phone, name, gender, photoAt}`; `PUT /me/profile {name, gender?}`. Names are 2-60 letters in any script.
- Gender is set once, then locked (409; support changes it). It decides who can book women-drivers-only rides: `POST /rides` with `womenOnly: true` needs a `female` profile (403 otherwise).
- One gender per person: a driver application with a different gender than the profile is refused (409), and saving an application fills in an unset profile gender.
- Photo (`src/users/photos.ts`): `PUT /me/profile/photo` (multipart `file`, JPEG/PNG by the bytes, max 2 MB, 10 per 10 min), `GET` (the image), `DELETE`. Only the owner sees it: drivers never see riders' faces.
- `GET /trips/:id/driver-photo`: the rider of an active trip gets the driver's registration selfie (admin matched it to the CNIC, and the driver can't swap it). 404 for anyone else and once the trip ends. Images are served `private, no-store`.
- Metadata stripped on upload (`src/common/image-meta.ts`), for profile photos and every driver document: JPEG EXIF/XMP/IPTC/comments go (only the orientation is kept), PNG text/time/EXIF chunks go. GPS in a selfie would otherwise reveal where the driver lives. Damaged files are refused (400).

## In-app chat and calls (`src/rides/comms.service.ts`)

Spec 2.1: rider and driver talk without ever seeing each other's number.
- Chat: `GET /trips/:id/messages` (last 100; the trip's two people, also after the trip, for reports), `POST /trips/:id/messages {text ≤500}` (active trip only, 30 a minute). Text is sealed with `FieldCipher`; the other side gets `chat.message` live and a push without the text.
- Calls: `POST /trips/:id/call` starts or joins the trip's LiveKit voice room (`call-<tripId>`) and rings the other side (`call.incoming` + a loud push). The token is microphone-only and its identity is `rider`/`driver`, not the account. `POST /trips/:id/call/end` sends `call.ended`. Active trips only; 10 call starts per 10 minutes. Calls are not recorded.

## Share trip (`src/rides/share.service.ts`)

- `POST /trips/:id/share` (rider or driver, active trip, max 5 links each, 10 per 10 min) returns `{url}` = `TRACKING_BASE_URL/t/<token>`, the same page as SOS links. Only the token's SHA-256 is stored.
- `GET /track/:token` (public, rate-limited) answers `kind: 'trip'` with status, pickup/drop-off addresses, driver first name, vehicle + plate and the driver's live position. No phones, ids or rider name. 410 once the trip ends. SOS links answer `kind: 'sos'` as before.

## Saved places (`src/users/places.ts`)

- `GET /me/places/recent`: last 5 different pickups/drop-offs from the user's own requests. `GET /me/places`; `PUT /me/places {places: [{kind: home|work|other, name, address, lat, lng}]}` replaces the list (max 10, one home, one work; order kept).
- Name, address and coordinates are sealed with AES-256-GCM (`FieldCipher`): a home address in a database leak is a stalking risk. Only `kind` is in clear, so the database can enforce one home and one work.

## Ratings and reports (`src/rides/ratings.service.ts`)

- `POST /trips/:id/rating {stars 1-5, comment?}`: the trip's rider only, after it's completed, within 7 days, once (409 after). Drivers don't rate riders (not in the spec).
- Drivers' averages show as `driver.rating: {average, count}` on offers (`GET /rides/:id`, `ride.offer`) and on `GET /trips/current`. `{average: null, count: 0}` = new driver.
- `GET /trips/history?as=rider|driver&page=N`: finished trips (completed or cancelled), newest first, 20 a page, with `hasMore`. Riders get the driver card, `myRating` and `canRate`; drivers get no rider identity and no per-trip stars, so a low rating can't be traced to a rider. Both get `reported`.
- `POST /trips/:id/report {category, details}`: rider or driver, any time during or after the trip, once each. Staff get `report.created` live; reports wait in `trip_reports` (status `open`) for the ops screens.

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
| Profile: name + gender, gender locked, women-only for women riders (`src/users`) | done (no photo yet) |
| In-app chat (encrypted) and voice calls via LiveKit (`src/rides`) | done (needs LiveKit) |
| Share trip: live tracking link for family (`src/rides`) | done (the tracking web page is in the dashboard, not built yet) |
| Saved places: home, work, favourites, encrypted (`src/users`) | done |
| Ratings (rider rates driver) and trip problem reports (`src/rides`) | done (ops screens to handle reports: dashboard) |
| Push notifications: FCM to the phone when the app is closed (`src/push`) | done (needs the Firebase project + service account) |
| Rides: requests, fare offers, matching, trips, live updates (`src/rides`, `src/realtime`) | done |
| Daily fee: 8% to a cap, alerts, 5th-day block, in-app top-up, payment webhook (`src/fees`) | done (payment company not wired yet) |
| Emergency SOS: incidents, live video, recordings, trusted contacts, safety desk (`src/sos`) | done (needs a LiveKit server) |
| Navigation: routes, fare suggestion, address search, landmarks (`src/navigation`) | done (needs Valhalla + Photon servers) |

### Navigation (`src/navigation`)

- The app draws the map itself (MapLibre + Protomaps PMTiles from R2/CDN, no backend). Snapping to the road, progress, spoken instructions and re-routing run in the app; to re-route it calls `POST /routes` again.
- The backend proxies the private Valhalla and Photon servers: only signed-in users, only points in or near Islamabad/Rawalpindi (about 25 km of padding), 5 s timeout. Their errors become 422 (no route) or 503 (down), never raw.
- Suggested fare = base + per km + per minute, rounded to 10 PKR, never below the minimum. Rates live in `fare_config` (car 100 + 45/km + 5/min, min 200; bike 40 + 22/km + 2/min, min 100; rickshaw 70 + 32/km + 3/min, min 150; premium 150 + 60/km + 7/min, min 300). The rider proposes the fare, but it must be 70%–150% of the suggestion.
- Search shows our own landmarks first (nearest first), then Photon results limited to the service area.

| Method | Path | Who | What |
|---|---|---|---|
| POST | `/routes` | any user | `{ from, to, vehicleType }`: `distanceKm`, `durationSec`, `shape` (polyline6), `maneuvers` (Valhalla `type` for the app's Urdu phrases, English `instruction`) |
| POST | `/fares/estimate` | any user | `{ pickup, dropoff, vehicleType }`: `distanceKm`, `durationMin`, `suggestedFare`, `minFare`, `maxFare`, `fareOptions` (4 picks), `shape` |
| GET | `/places/search?q=&lat=&lng=` | any user | Up to 10 places |
| GET | `/places/reverse?lat=&lng=` | any user | The address under a pin |
| GET / POST | `/admin/landmarks` | ops/admin | List / add `{ name, lat, lng }` (audit-logged) |
| DELETE | `/admin/landmarks/:id` | ops/admin | Remove (audit-logged) |

### Emergency SOS (`src/sos`)

- Rider or driver presses SOS on an active trip. One live incident per trip; pressing again returns it.
- On trigger: `sos.opened` to every connected staff socket (the dashboard alert list), `sos.started` to both phones. The driver app starts camera + mic and streams to LiveKit room `sos-<id>`; the rider app records audio.
- The rider's trusted contacts (max 5), and the driver's own when the driver pressed SOS, get an SMS with `<TRACKING_BASE_URL>/t/<token>`. The page calls `GET /track/:token`: latest rider and driver positions only, no names or phones. The link stops working (410) once the incident closes.
- Every 15 s the server asks LiveKit if the driver's video is live. Missing for more than 60 s: the driver is suspended pending review and taken offline. If LiveKit is unreachable, nobody is suspended.
- Closing needs an outcome. `false_alarm` / `warning`: a suspension caused by this incident is lifted. `ban` / `police_case`: the driver stays suspended; `police_case` also puts the recordings on legal hold.
- Driver video is recorded on the server: whenever the 15 s check sees the driver's video live and no recording running, it starts a LiveKit Egress recording (`StartEgress`, participant video + audio) to `sos/<incident>/<driver>/server-<ms>.mp4` and registers it (`size_bytes` 0 = server recording). LiveKit Egress must be configured with our R2 bucket as its storage; no storage secret goes in the request.
- Rider audio and other phone recordings upload straight to R2 by a 15-minute signed URL pinned to type and size, while the incident is live or up to 10 minutes after it closes (the last chunk). They are deleted after 30 days, unless on legal hold or the incident is still open (daily job, 04:30 PKT).
- Staff never see or act on an incident where they are the rider or driver. Viewing, accepting, watching, playing a recording, and closing are all audit-logged.

| Method | Path | Who | What |
|---|---|---|---|
| GET / PUT | `/me/trusted-contacts` | any user | `{ contacts: [{ name, phone }] }`, max 5, replaces the list |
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
- Fee = 8% of each completed ride (rounded per ride) until the day's cap: bike 200, rickshaw 300, car 400, premium 500 PKR. From the `fee_config` table. No fee, no bill.
- Once a day's dues are 2 days old: one SMS + `fees.unpaid` push per driver per day, with total and days left.
- A day unpaid when its 5th day starts blocks going online and taking offers; the job also takes the driver offline. Paying unblocks at once.

| Method | Path | Who | What |
|---|---|---|---|
| GET | `/driver/fees` | driver | Today's rides, fee so far, cap, `capReached`, unpaid days, `blocksInDays` |
| POST | `/driver/fees/top-up` | driver | One checkout for every unpaid day: `{ ref, amount, days, checkoutUrl }` |
| POST | `/webhooks/payments` | payment partner | Signed: `X-Signature` = hex HMAC-SHA256 of raw body. `{ txnId, billRef, amount, paidAt }`. Exact amount only; repeats ignored |
| GET | `/admin/fee-bills?status=&page=` | ops/admin | Bills by status |
| POST | `/admin/fee-bills/:id/waive` | ops/admin | `{ reason }`. Audit-logged; never your own bill |

Not wired yet: the payment company's checkout (stand-in, refused in production) and its real webhook format.

### Rides API (`src/rides`)

All routes need a bearer token.

| Method | Path | Who | What |
|---|---|---|---|
| POST | `/rides` | rider | `{ vehicleType, womenOnly?, pickup:{lat,lng,address}, dropoff:{...}, offeredFare }`. Islamabad/Rawalpindi only. Open 10 min. One open request at a time |
| GET | `/rides/:id` | rider | Own request with pending offers (driver first name, vehicle, plate, rating, `arrivalMinutes`: straight line x 1.4 at city speed) |
| POST | `/rides/:id/offers/:offerId/accept` | rider | Creates the trip |
| POST | `/rides/:id/offers/:offerId/decline` | rider | That driver is told (`ride.closed`), stops seeing the request and can't offer on it again |
| PUT | `/rides/:id/fare` | rider | `{ offeredFare }`: raise only, open requests only. Resets the 10 min, sends `ride.updated` to nearby drivers (no push) |
| POST | `/rides/:id/cancel` | rider | While still open |
| PUT | `/driver/location` | driver | `{ lat, lng, online }`, every few seconds. Online needs an approved application |
| GET | `/driver/ride-requests` | driver | Open requests within 5 km, same vehicle type; women-only ones for women drivers only |
| POST | `/driver/ride-requests/:id/offers` | driver | `{ amount }`: same as the rider's fare to accept it, or a counter. Re-send to change it |
| GET | `/trips/current` | either | Active trip, with the driver's live location for the rider |
| POST | `/trips/:id/{arrive,start,complete}` | driver | In that order |
| POST | `/trips/:id/cancel` | either | Before the ride starts |
| POST | `/trips/:id/confirm` | rider | After completion; feeds fraud checks |

Live updates: Socket.IO at path `/realtime`, `auth: { token }`, wait for `ready`. Events: `ride.requested` (nearby drivers), `ride.offer` (rider), `ride.updated` (nearby drivers: fare raised), `ride.accepted` / `ride.closed` (drivers), `trip.updated` (both). Push only; the socket closes when the access token expires, reconnect with a fresh one.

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

### Staff sign-in (web dashboard, `src/auth/staff-auth.*`)

Roles: `safety` (SOS desk), `ops` (drivers, landmarks), `finance` (fee bills), `admin` (everything). Every `/admin/*` route is `@Staff(role)`: only a browser session that passed the authenticator code, only those roles. App bearer tokens never reach them, a staff member's included (their app sign-in is one factor).

| Method | Path | What |
|---|---|---|
| POST | `/staff/auth/otp/request` | `{ phone, deviceId }`. SMS code to staff numbers only; same 202 for anyone |
| POST | `/staff/auth/sign-in` | `{ phone, deviceId, code }`. Sets a pending session cookie (5 min, good for nothing yet). Not set up yet but invited: `{ next: 'enroll', ticket, uri }` (no cookie). Neither: 403 |
| POST | `/staff/auth/enroll` | `{ ticket, code }`. Confirms the new authenticator (ticket: 10 min, single use, stored hashed), signs in with a verified session, returns 10 recovery codes once |
| POST | `/staff/auth/mfa` | `{ code }` or `{ recoveryCode }`. Completes sign-in under a new session id; audit-logged |
| POST | `/staff/auth/sign-out` | Ends this browser's session |
| GET | `/staff/auth/me` | `{ id, role, name }` |

- Sessions (`staff_sessions`) and authenticators (`mfa_*`) use `@nestjs/authentication`'s session and TOTP services on our Postgres stores (`staff-auth.store.ts`, checked by the library's contract tests). Cookie `__Host-sid`, HttpOnly, Secure; 30 min idle, 12 h absolute. TOTP secrets encrypted with `MFA_ENCRYPTION_KEY`; each code works once; 5 wrong codes lock for 15 min.
- The cookie is ignored on a POST from another origin than `DASHBOARD_ORIGIN`, and sign-in from another origin is refused (CSRF).
- Losing the staff role ends the session on the next request.
- Staff are added by an admin on the dashboard (24-hour invite; the person's first sign-in sets up their authenticator). The very first admin comes from the server: `npm run build && npm run staff -- add +923001234567 admin` prints the authenticator link, asks for a code, and prints 10 recovery codes once. `npm run staff -- remove <phone>` demotes, wipes the authenticator and ends sessions.
- `TRUST_PROXY` (e.g. `loopback, 10.0.0.0/8`): proxies whose `X-Forwarded-For` is believed, so rate limits and the audit log see the real client IP behind the dashboard and load balancer. Unset = trust none.
- `GET /admin/sos/events` (safety, admin): Server-Sent Events for the dashboard: `sos.opened`, `sos.location`, `sos.accepted`, `sos.closed`, `sos.stream_lost`, plus `ready` and a `ping` every 25 s. The session is re-checked every 30 s without sliding its idle timeout, and the stream ends when it's gone or the role is lost; it also ends after 10 minutes (the browser reconnects through the guard) and on shutdown. In-process only, like the socket rooms.
- `GET /admin/sos/:id/live`: status and trail for the open incident page to refresh; not audit-logged per call (opening the incident is).

### Ops and finance staff API (`src/admin/ops.ts`, `src/fees`)

All `@Staff(...)`: dashboard session with the authenticator step. Every action that needs a reason stores it in `audit_log.details`.

| Role | Method | Path | What |
|---|---|---|---|
| ops | GET | `/admin/trips?status&phone&from&to&page` | Newest first, 50 a page. Phone = rider's or driver's (exact). Dates are Pakistan days. No phones in the list |
| ops | GET | `/admin/trips/:id` | Everything: both phones, car, times, rating, reports, decrypted chat, SOS incidents. Audit-logged (`trip.viewed`) |
| ops | GET | `/admin/reports?status=open\|closed&page` | "Report a problem" queue, oldest open first; `by` is rider or driver |
| ops | POST | `/admin/reports/:id/close` | `{ resolution }` (5-2000 chars). 409 if already closed |
| ops | POST | `/admin/drivers/:id/suspend` | `{ reason }`. Offline at once, no going online, off ride requests; push to the driver |
| ops | POST | `/admin/drivers/:id/unsuspend` | `{ reason }`. Lifts any suspension (staff's, or the SOS video rule after review). 409 if not suspended |
| finance | GET | `/admin/fee-bills?status&phone&page` | Bills with the driver's name, `dueAt` (when it blocks) and `blocking` |
| finance | POST | `/admin/fee-bills/:id/extend` | `{ until (ISO time), reason }`. Within 30 days, later than the current block date |
| finance | POST | `/admin/fee-bills/:id/waive` | `{ reason }` |
| finance | GET | `/admin/payments?outcome&billRef&page` | Payment notices, newest first; raw payload left out |
| finance | GET | `/admin/revenue?from&to` | Per shift day and vehicle: bills, billed, paid, waived, unpaid. At most 92 days |

Staff can't suspend, unsuspend, waive or extend for their own driver account. A bill's block date is the start of its 5th day, or `due_extended_to` when finance set one (`isBlocked`, the daily job, alerts and the driver's fee screen all use it).

### Admin API (`src/admin/settings.ts`, `staff.ts`, `audit.ts`)

All `@Staff()` with no role: admins only.

| Method | Path | What |
|---|---|---|
| GET | `/admin/settings` | `{ today, fees, fares }`: every fee-tier and fare-rate row, past and upcoming |
| PUT | `/admin/settings/fees` | `{ vehicleType, percent, dailyCap, effectiveFrom }`. From a shift day after today (within a year); replaces an upcoming change for the same day |
| PUT | `/admin/settings/fares` | `{ vehicleType, base, perKm, perMin, minimum, effectiveFrom }`. Same date rule |
| DELETE | `/admin/settings/:fees\|fares/:id` | Withdraws a change that hasn't started (409 once in force) |
| GET | `/admin/staff` | Staff: phone, name, role, authenticator set up, invite expiry, last sign-in |
| POST | `/admin/staff` | `{ phone, role }`. Makes someone staff (account created if new) with a 24-hour invite |
| PUT | `/admin/staff/:id/role` | `{ role }`. Ends their sessions |
| POST | `/admin/staff/:id/reset-authenticator` | Old authenticator stops working, new invite, sessions ended |
| DELETE | `/admin/staff/:id` | Back to a normal user, authenticator wiped, sessions ended |
| GET | `/admin/audit?phone&action&target&from&to&page` | Newest first, 100 a page; `action` is a prefix, `target` exact |

Every change is audit-logged (settings with the values in `details`). Admins can't change their own staff account, so nobody locks themselves out. Rates never change for a shift day already started, so bills and suggested fares already given stay as they were.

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
