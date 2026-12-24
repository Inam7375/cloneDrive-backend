# Backend modules: what is built

This document goes through the backend one module at a time. For each module it says what the module is for and who uses it. It also lists the forms (the fields each screen sends), the endpoints, what is stored, and the security rules.

**Users of the system:**
- **Rider:** the customer.
- **Driver:** motorbike, rickshaw, small car or premium AC car.
- **Staff:** use the web dashboard, in four roles:
  - `safety`: the SOS desk
  - `ops`: drivers, trips and reports
  - `finance`: fees
  - `admin`: everything

Riders and drivers use **one mobile app** with a rider mode and a driver mode. Everyone signs in with a phone number. A rider becomes a driver by applying (module 3) and being approved by ops.

**Stack:** NestJS 12 (TypeScript), PostgreSQL via Drizzle, Socket.IO for realtime, Cloudflare R2 for files, LiveKit for live video and calls, FCM for push notifications.

**Conventions used throughout:**
- Every request body is validated with a schema, and unknown fields are refused.
- Every route needs a signed-in user unless it is marked **public**.
- Staff routes need a dashboard session that has passed the authenticator step, and the right role.
- Every staff action is written to the append-only audit log.

---

## Contents

1. [Authentication (riders and drivers)](#1-authentication-riders-and-drivers)
2. [Staff authentication (web dashboard)](#2-staff-authentication-web-dashboard)
3. [Driver registration and approval](#3-driver-registration-and-approval)
4. [User profile, photo and saved places](#4-user-profile-photo-and-saved-places)
5. [Rides and fare haggling](#5-rides-and-fare-haggling)
6. [Trips](#6-trips)
7. [Ratings and reports](#7-ratings-and-reports)
8. [In-app chat and calls](#8-in-app-chat-and-calls)
9. [Share trip with family](#9-share-trip-with-family)
10. [Emergency SOS](#10-emergency-sos)
11. [Navigation, maps and suggested fares](#11-navigation-maps-and-suggested-fares)
12. [Daily driver fee and payments](#12-daily-driver-fee-and-payments)
13. [Push notifications and realtime](#13-push-notifications-and-realtime)
14. [Device integrity and fake GPS](#14-device-integrity-and-fake-gps)
15. [Staff: ops screens](#15-staff-ops-screens)
16. [Staff: finance screens](#16-staff-finance-screens)
17. [Staff: admin (settings, staff, audit log)](#17-staff-admin-settings-staff-audit-log)
18. [Common pieces](#18-common-pieces)
19. [Background jobs](#19-background-jobs)
20. [Database tables](#20-database-tables)

---

## 1. Authentication (riders and drivers)

**Folder:** `src/auth/` (`auth.controllers.ts`, `otp.service.ts`, `refresh-token.store.ts`, `auth.ts`)

**Purpose:** sign-up and sign-in for everyone in the mobile app, using the phone number only. There are no passwords and no separate sign-up form.
- **Sign-up and sign-in are the same flow.** The first time a number verifies a code, the account is created.
- **Riders and drivers use the same sign-in.** Driver-only features unlock after the driver application (module 3) is approved.

### Forms

**Sign-in, step 1: phone number**

| Field | Rules |
|---|---|
| `phone` | Pakistani mobile: `03XXXXXXXXX`, `923XXXXXXXXX` or `+923XXXXXXXXX` (spaces and dashes allowed). Stored as `+923XXXXXXXXX` |
| `deviceId` | Random id of the phone install, 8 to 128 characters |

The server sends a 6-digit SMS code, valid for 2 minutes. It returns an integrity nonce for the device check (module 14).

**Sign-in, step 2: SMS code**

| Field | Rules |
|---|---|
| `phone`, `deviceId` | Same as step 1 |
| `code` | 6 digits |
| `integrityToken` | Optional. The Play Integrity verdict for the nonce |

The server returns `accessToken` (15 minutes), `refreshToken` (rotating) and `deviceCheck`.

### Endpoints

| Method | Path | Who | What |
|---|---|---|---|
| POST | `/auth/otp/request` | public | Send the SMS code (always answers 202, so numbers can't be probed) |
| POST | `/auth/otp/verify` | public | Check the code; create the account on first sign-in; issue tokens |
| POST | `/auth/token/refresh` | public | `{ refreshToken }`: new token pair. Each refresh token works once |
| POST | `/auth/logout` | public | `{ refreshToken }`: sign this device out |
| GET | `/auth/sessions` | user | The user's signed-in devices |
| DELETE | `/auth/sessions/:sessionId` | user | Sign one device out |

### Stored
- `users`: phone, role, name, gender, photo.
- `otp_challenges`: the code is stored only as a keyed hash.
- `refresh_tokens` and `revoked_refresh_families`: tokens are stored only as hashes.

### Security
- **Limits on codes:**
  - A code works once, only on the device that asked for it, with at most 5 guesses.
  - At most 1 code a minute and 5 an hour per number, and 10 an hour per device.
- **Refresh tokens:** reusing a spent refresh token signs that device out completely (theft detection).
- **Fresh user data:** the user is loaded on every request, so a role change or deletion applies at once.
- **Dev SMS sender:** it only logs codes, and refuses to start in production.

---

## 2. Staff authentication (web dashboard)

**Folder:** `src/auth/` (`staff-auth.controller.ts`, `staff-auth.store.ts`, `auth.ts`), `src/scripts/staff.ts`

**Purpose:** sign-in for staff on the web dashboard, with two factors (spec §6): an SMS code, then an authenticator-app code (TOTP). The session lives in a cookie that page scripts can't read.

### Forms

**Staff sign-in, step 1:** `phone`, `deviceId` (one random id per browser). An SMS code is sent only to staff numbers, but the answer is the same for anyone.

**Staff sign-in, step 2: SMS code.** `phone`, `deviceId`, `code`. The answer depends on the account:
- **Authenticator already set up:** a pending session cookie (5 minutes, which opens nothing yet) and `{ next: 'mfa' }`.
- **Added by an admin, not set up yet:** `{ next: 'enroll', ticket, uri }`. The dashboard draws a QR code from `uri`.
- **Neither:** 403 "Your authenticator is not set up. Ask an admin."

**Authenticator setup (first sign-in only).** `ticket` plus `code` from the new app. This signs the person in and returns 10 recovery codes, shown once.

**Staff sign-in, step 3:** `code` (6 digits from the app) or `recoveryCode`. This gives the full session.

### Endpoints

| Method | Path | Who | What |
|---|---|---|---|
| POST | `/staff/auth/otp/request` | public | Send the SMS code (staff numbers only) |
| POST | `/staff/auth/sign-in` | public | Check the SMS code |
| POST | `/staff/auth/enroll` | public | First sign-in: confirm the new authenticator |
| POST | `/staff/auth/mfa` | public | Authenticator or recovery code; completes sign-in |
| POST | `/staff/auth/sign-out` | public | End this browser's session |
| GET | `/staff/auth/me` | any staff | `{ id, role, name }` |

### Stored
- `staff_sessions`: by hash.
- `mfa_totp`: secrets encrypted with `MFA_ENCRYPTION_KEY`.
- `mfa_recovery_codes`: by slow hash.
- `mfa_failures`.
- `staff_invites`: 24-hour invite, plus a 10-minute single-use setup ticket stored as a hash.

### Security
- **Session lifetime:** signed out after 30 minutes idle, and after 12 hours at most.
- **Cookie:** `__Host-sid` (HttpOnly, Secure, SameSite=Lax). Its id is replaced after the second factor.
- **Other sites:** the cookie is ignored on a POST from another site, and sign-in from another site is refused (CSRF).
- **Authenticator codes:** each code works once, and 5 wrong codes lock it for 15 minutes.
- **App tokens:** they never work on staff routes, even a staff member's.
- **Losing the role:** ends the session on the next request.
- **First admin:** created only on the server, with `npm run staff -- add <phone> admin`.

---

## 3. Driver registration and approval

**Folder:** `src/drivers/`

**Purpose:** a signed-in user applies to drive. They fill in their details, upload 7 documents and submit. Ops review the application on the dashboard and approve or reject it.

### Forms

**Driver details form** (`PUT /driver/application`)

| Field | Rules |
|---|---|
| `vehicleType` | `bike` (Motorbike), `rickshaw`, `car` (Simple Small Car) or `premium` (Premium AC Car) |
| `fullName` | 3–100 characters |
| `gender` | `male` or `female` (must match the profile; it fills an unset profile gender) |
| `cnic` | 13 digits, dashes allowed. Stored encrypted, plus a hash so one CNIC = one driver |
| `licenseNumber` | 1–30 characters |
| `vehiclePlate` | 2–15 characters, letters, digits, space or dash; upper-cased |
| `vehicleMake`, `vehicleModel` | 1–40 characters each |
| `vehicleColor` | 1–30 characters |
| `vehicleYear` | 1980 to next year |
| `recordingConsent` | Must be `true` (camera recording during an SOS) |

**Document upload form** (`PUT /driver/application/documents/:type`, multipart field `file`)
- **Types:** `cnic_front`, `cnic_back`, `selfie`, `driving_license`, `vehicle_registration`, `vehicle_photo`, `police_certificate`. The police certificate is **optional** (the Terms say it isn't needed); the other 6 are required to submit.
- **Files accepted:** JPEG, PNG or PDF, as detected from the bytes (not the name), up to 5 MB.
- **Hidden photo data:** location and device data are stripped from photos.

**Submit:** `POST /driver/application/submit`. This works once all details and documents are in.

**Review (ops):** approve, or reject with a `reason` (5–500 characters) that the driver sees. A rejected driver can fix the application and resubmit.

### Endpoints

| Method | Path | Who | What |
|---|---|---|---|
| GET | `/driver/application` | user | Own application (CNIC masked to its last 4 digits) |
| PUT | `/driver/application` | user | Save details (while draft or rejected) |
| PUT | `/driver/application/documents/:type` | user | Upload one document (20 a minute) |
| POST | `/driver/application/submit` | user | Send for review |
| GET | `/admin/driver-applications?status&page` | ops | Queue by status, oldest first |
| GET | `/admin/driver-applications/:userId` | ops | Full application: CNIC in clear, 60-second document links, fake-GPS count. Audit-logged |
| POST | `/admin/driver-applications/:userId/approve` | ops | Approve (push to the driver) |
| POST | `/admin/driver-applications/:userId/reject` | ops | Reject with a reason and, optionally, `documents`: the types to upload again. The driver sees them as `rejectedDocuments` until they resubmit |

**Vehicles (up to 4 per driver).** Approval turns the application's vehicle into the first, active vehicle. Extra ones are reviewed one by one. Going online locks the active vehicle until 04:00, so a shift day has one vehicle type and one fee cap. The chosen vehicle's details are copied into the application's vehicle columns, which matching, fees and driver cards read.

| Method | Path | Who | What |
|---|---|---|---|
| GET | `/driver/vehicles` | driver | `{ max, activeVehicleId, lockedUntil, vehicles[] }` with documents and `selected` |
| POST | `/driver/vehicles` | approved driver | Add a `draft` vehicle (409 at 4, or a repeated plate) |
| PUT | `/driver/vehicles/:id` | driver | Edit while `draft`/`rejected` |
| PUT | `/driver/vehicles/:id/documents/:type` | driver | `vehicle_registration` or `vehicle_photo`, 5 MB |
| POST | `/driver/vehicles/:id/submit` | driver | To `pending`; staff get `vehicle.submitted` |
| PUT | `/driver/active-vehicle` | driver | `{ vehicleId }`: an approved one, while offline and unlocked |
| GET | `/admin/vehicles?status&page` | ops | Review queue |
| GET | `/admin/vehicles/:id` | ops | Details with 60-second document links. Audit-logged |
| POST | `/admin/vehicles/:id/approve`, `/reject` | ops | Decide; the driver gets `driver.vehicle`. Audit-logged |

### Stored
- `driver_applications`: details, status, suspension, reviewer.
- `driver_documents`: R2 key, type, size.

### Security
- **CNIC:** field-level encryption.
- **Files:** stored under keys the server chooses; only short-lived signed links leave the server.
- **Self-review:** staff can't review their own application.
- **Decisions:** every view and decision is audit-logged.

---

## 4. User profile, photo and saved places

**Folder:** `src/users/` (`profile.ts`, `photos.ts`, `places.ts`)

### Profile form (`PUT /me/profile`)

| Field | Rules |
|---|---|
| `name` | 2–60 letters in any script (Urdu included); spaces and `. ' -` allowed |
| `gender` | `male` or `female`. **Set once, then locked** (only support can change it), because it decides who may book women-drivers-only rides |

### Profile photo (`PUT /me/profile/photo`, multipart `file`)
- **Files:** JPEG or PNG, up to 2 MB, 10 uploads per 10 minutes. Location and device data are stripped; the rotation tag is kept.
- **Who sees it:** only the owner; drivers never see riders' faces.
- **What riders see:** the driver's **registration selfie**, which an admin matched to the CNIC, rather than a photo the driver could change.

### Saved places form (`PUT /me/places`, the whole list at once)
- Up to 10 places: `kind` (`home`, `work` or `other`), `name` (1–40 characters), `address` (up to 200, optional), `lat`, `lng`. At most one home and one work.
- Each place is stored **encrypted**.

### Endpoints

| Method | Path | Who | What |
|---|---|---|---|
| GET / PUT | `/me/profile` | user | `{ phone, name, gender, photoAt }` |
| GET / PUT / DELETE | `/me/profile/photo` | user | Own photo |
| GET | `/trips/:id/driver-photo` | rider of the trip | The driver's selfie, only while the trip is active |
| GET / PUT | `/me/places` | user | Saved places |
| GET | `/me/rating` | user | Own reputation: `{ asRider, asDriver }` (average, count, cancel %) |
| GET | `/me/places/recent` | user | The last 5 different pickups and drop-offs from their own requests, newest first: `[{ address, lat, lng }]` |

**Stored:** `users` (`name`, `gender`, `photo_at`) and `saved_places`.

---

## 5. Rides and fare haggling

**Folder:** `src/rides/` (`rides.service.ts`, `rides.controllers.ts`, `geo.ts`)

**Purpose:** the inDrive-style model. The rider proposes a fare, and nearby drivers either accept it or offer their own price. The rider picks a driver, or raises the fare for everyone.

### Rider: request a ride form (`POST /rides`)

| Field | Rules |
|---|---|
| `vehicleType` | `bike` (Motorbike), `rickshaw`, `car` (Simple Small Car) or `premium` (Premium AC Car) |
| `pickup`, `dropoff` | `{ lat, lng, address }`, inside the service area (Islamabad, Rawalpindi, and Peshawar) |
| `offeredFare` | Whole PKR, **70%–150% of our suggested fare** for that route and type (the backend routes it itself; outside: 400 `The fare must be between Rs X and Rs Y for this trip`). Raises and drivers' asks are held to the same range |
| `womenOnly` | Optional. Only riders whose profile gender is female |
| `autoMatch` | Optional, default `false`. On: the first driver who accepts the rider's fare gets the ride, without the rider picking |

The request stays open for 10 minutes. A rider can have only one open request.

### Driver: go online / location form (`PUT /driver/location`)
- **Fields:** `lat`, `lng`, `online` and `mocked` (the phone's fake-location flag). Going from offline to online also needs `integrityToken`.
- **Frequency:** sent about every 10 seconds. A driver who stops sending for 2 minutes is no longer matched.
- **Going online is refused when the driver:**
  - isn't approved
  - is suspended
  - has a fee bill unpaid for 7 days or more (module 12)
  - fails the device check (module 14)

### Driver: make an offer form (`POST /driver/ride-requests/:id/offers`)
- **Field:** `amount` (50–50,000 PKR).
- **Arrival time:** each offer includes an estimate (straight-line distance × 1.4, at 22 km/h for cars and 26 km/h for bikes).

### Endpoints

| Method | Path | Who | What |
|---|---|---|---|
| POST | `/rides` | rider | Create a request |
| GET | `/rides/:id` | the rider | Request and its offers, each with driver card, rating and arrival minutes |
| POST | `/rides/:id/offers/:offerId/accept` | the rider | Pick a driver: creates the trip |
| POST | `/rides/:id/offers/:offerId/counter` | the rider | `{ amount }`: **one counter per driver**, strictly between the rider's fare and that driver's ask (and in the 70–150% range). The driver gets `ride.counter`. A new ask from the driver clears it |
| POST | `/rides/:id/offers/:offerId/decline` | the rider | Hide that driver's offer (they can't see the request again) |
| PUT | `/rides/:id/fare` | the rider | `{ offeredFare }`: any amount in the 70%–150% range, up or down (the app's −5/+5 stepper); resets the 10 minutes; drivers are told |
| POST | `/rides/:id/cancel` | the rider | Cancel the request. Optional `{ reason, note }`: `plans_changed`, `fare_wrong`, `other`; note up to 300 characters |
| GET | `/driver/integrity-nonce` | driver | Nonce for the go-online device check |
| PUT | `/driver/location` | driver | Heartbeat, online and offline |
| GET | `/driver/ride-requests` | driver | Open requests within 5 km for this vehicle type, each with `rider: { firstName, rating }` (first name only, stars, cancel rate). If the rider turned **"Show your location to drivers" off**, the pickup is rounded to ~500 m, `distanceKm` to 0.5 km and `pickupAddress` is `null` until they accept a driver; the trip has the exact point |
| POST | `/driver/ride-requests/:id/offers` | driver | Offer a price. With **auto-match** on and the amount equal to the rider's fare, the trip starts at once: `{ status: 'accepted', tripId }`; both sides get `ride.accepted`; a later driver gets 404/409 |
| POST | `/driver/ride-requests/:id/ignore` | driver | 204. That driver stops seeing the request; it stays open for others |
| GET | `/rides/current` | rider | The open request with offers and fare band, after a restart; 404 if none |
| POST | `/driver/ride-requests/:id/counter` | driver | `{ accept }` to the rider's counter. Accept starts the trip at the counter price (rider gets `ride.accepted`); decline keeps the ask (rider gets `ride.counter_declined`) |

**Stored:** `ride_requests`, `ride_offers` and `driver_locations`.

### Security
- **Ownership:** only the request's rider can see it and act on it.
- **Who sees requests:** only approved, online, unsuspended drivers of the right vehicle (female drivers only for women-only requests), within 5 km.
- **One active trip each:** the database allows one active trip per driver and per rider, even when accepts arrive at the same moment.

---

## 6. Trips

**Folder:** `src/rides/trips.service.ts`

**Purpose:** what happens after the rider accepts an offer. The driver moves the trip along; either side can cancel before it starts; the rider confirms the end and pays cash.

### Trip actions (`POST /trips/:id/:action`)

| Action | Who | When |
|---|---|---|
| `arrive` | driver | `driver_assigned` → `driver_arrived` |
| `start` | driver | → `in_progress` |
| `complete` | driver | → `completed` |
| `cancel` | either | before `in_progress`. Own route, see below |
| `no_show` | driver | `driver_arrived`, **5 minutes** after arriving → `cancelled`. Counts as the **rider's** cancellation (`cancelledBy` = rider, `cancelReason` = `no_show`). Too early: 409 `Wait 5 minutes at pickup before reporting a no-show` |
| `confirm` | rider | after `completed` (helps catch fake trips) |

### Endpoints

| Method | Path | Who | What |
|---|---|---|---|
| GET | `/trips/current` | rider or driver | The active trip: pickup, drop-off, driver card, and the driver's live position (rider only). The driver also gets `rider.rating` |
| GET | `/trips/history?as=rider\|driver&page` | user | Past trips, 20 a page, with `cancelReason`, `myRating` (the stars this user gave) and `canRate`. A driver sees the passenger's first name and overall stars (`passenger`), never the rider's stars for this trip |
| GET | `/trips/:id` | user | One trip the caller rode or drove, any status, same item and privacy as history; 404 for anyone else |
| POST | `/trips/:id/cancel` | either | Cancel before the ride starts. Optional `{ reason, note }`. Rider reasons: `plans_changed`, `wrong_pickup`, `long_wait`, `other`. Driver reasons: `vehicle_problem`, `cant_do_ride`, `other`. Another side's reason gets 400. The `trip.updated` event carries `cancelledBy` (`rider`/`driver`) and `cancelReason`, so the other app can ask "Were you pressured to cancel?" |
| POST | `/trips/:id/:action` | see above | Move the trip along |

**Stored:** `trips` (fare, status, times, who cancelled, cancel reason and note) and the request's cancel reason in `ride_requests`.

---

## 7. Ratings and reports

**Folder:** `src/rides/ratings.service.ts`

### Rating form (`POST /trips/:id/rating`)
- **Fields:** `stars` (1–5) and an optional `comment` (up to 300 characters).
- **Rules:** the rider rates the driver, and the driver rates the rider: only on a completed trip, within 7 days, once each.
- **Display:** `rating: { average, count, cancelRate }` on driver cards (riders see it) and on requests and the current trip (drivers see the rider's). `cancelRate` is the % of their completed or cancelled trips in the last 90 days that they cancelled (a no-show counts against the rider), `null` with no trips. Nobody sees a single rating, only staff.

### Report-a-problem form (`POST /trips/:id/report`)

| Field | Rules |
|---|---|
| `category` | `unsafe_driving`, `harassment`, `rude_behaviour`, `asked_more_money`, `wrong_vehicle_or_driver`, `pressured_to_cancel`, `other` |
| `details` | 10–1000 characters. Optional for `pressured_to_cancel` |

`pressured_to_cancel` is the one-tap "Were you pressured to cancel?" report, only on a **cancelled** trip (otherwise 409).

- Either side can report, once per trip.
- The report goes to the ops queue (module 15).

**Stored:** `trip_ratings` (rider → driver), `rider_ratings` (driver → rider) and `trip_reports` (with resolution, who closed it and when).

---

## 8a. Support chat

**Folder:** `src/support/`. One thread per app user with the support team (ops staff), encrypted at rest like trip chat.

| Method | Path | Who | What |
|---|---|---|---|
| GET | `/me/support` | app user | Their thread: `[{ id, text, fromSupport, at }]` (which staff member answered stays internal) |
| POST | `/me/support` | app user (20 per 10 min) | `{ text }`, 1–1000 characters. Staff get the `support.message` event (no text) |
| GET | `/admin/support?waiting&page` | ops | Threads, newest first: `userId`, `phone`, `name`, `lastAt`, `waiting` (the user wrote last). No message text |
| GET | `/admin/support/:userId` | ops | The thread. Audit-logged (`support.viewed`) |
| POST | `/admin/support/:userId` | ops | `{ text }` reply. Audit-logged; the user gets `support.reply` and a push without the text |

Staff never open or answer their own thread.

---

## 8. In-app chat and calls

**Folder:** `src/rides/comms.service.ts`

**Purpose:** the rider and driver can talk without ever seeing each other's phone number.

- **Chat** (`GET` / `POST /trips/:id/messages`):
  - Text only, 30 messages a minute.
  - Stored **encrypted** in `trip_messages`.
  - Only the two people on an active trip can use it.
- **Voice call** (`POST /trips/:id/call`, `POST /trips/:id/call/end`):
  - A LiveKit audio room per trip.
  - The identity in the room is `rider` or `driver`, never the account.
  - The other phone rings through a push notification.

---

## 9. Share trip with family

**Folder:** `src/rides/share.service.ts`, and the public part in `src/sos/`

- **Getting a link:** `POST /trips/:id/share` (rider or driver, active trip) returns a link `<TRACKING_BASE_URL>/t/<token>`. At most 5 links per person per trip.
- **What family see on the public page** (`GET /track/:token`):
  - the status, pickup and drop-off
  - the driver's first name
  - the car and plate
  - the car's live position
- **Never shown:** phone numbers, ids, or the rider's name.
- **Expiry:** the link stops working when the trip ends.
- **Storage:** only the token's hash is kept (`trip_shares`).

---

## 10. Emergency SOS

**Folder:** `src/sos/`

**Purpose:** the core safety feature. When the rider or driver presses SOS:
1. An incident opens and the safety desk is alerted at once.
2. The driver's camera and microphone stream and record automatically.
3. Trusted contacts get an SMS with a tracking link.
4. An agent handles the incident and closes it with an outcome.

### Forms
- **Trusted contacts** (`PUT /me/trusted-contacts`): up to **5** `{ name, phone }` (Pakistani mobile), each phone only once. On SOS they get an SMS with the tracking link: the rider's contacts always, and the driver's own contacts too when the driver pressed it.
- **Trigger** (`POST /sos`): `{ tripId, lat, lng }`.
- **Location updates** (`POST /sos/:id/location`): `{ lat, lng }`.
- **"I'm safe"** (`POST /sos/:id/safe`): only the person who pressed SOS. Sets `safeAt` (the first tap's time), alerts staff (`sos.safe`) and is audit-logged. The incident **stays open** until an agent closes it, because someone can be forced to tap it.
- **Recording upload slot** (`POST /sos/:id/recordings`): content type and size; returns a signed upload link.
- **Close (agent):** `outcome` (`false_alarm`, `warning`, `ban`, `police_case`) and `notes` (5–2000 characters).

### Endpoints

| Method | Path | Who | What |
|---|---|---|---|
| GET / PUT | `/me/trusted-contacts` | user | Contacts who get the SMS |
| POST | `/sos` | rider or driver of a trip | Open (or return the running) incident |
| POST | `/sos/:id/location` | participant | Live position |
| POST | `/sos/:id/safe` | who pressed SOS | "I'm safe": flags it, doesn't close it |
| POST | `/sos/:id/stream-token` | driver | LiveKit publish token |
| POST | `/sos/:id/recordings` | participant | Upload slot |
| GET | `/track/:token` | public | Positions for trusted contacts; gone when closed |
| GET | `/admin/sos?status&page` | safety | Alert list |
| GET | `/admin/sos/events` | safety | **Live events** (Server-Sent Events) for the dashboard |
| GET | `/admin/sos/:id` | safety | Full incident: phones, car, trail, recordings. Audit-logged |
| GET | `/admin/sos/:id/live` | safety | Status and trail, for refreshing the page |
| POST | `/admin/sos/:id/accept` | safety | Take the incident |
| POST | `/admin/sos/:id/watch-token` | safety | Watch the driver's camera live. Audit-logged |
| GET | `/admin/sos/:id/recordings/:recordingId/url` | safety | 60-second link to a recording. Audit-logged |
| POST | `/admin/sos/:id/close` | safety | Close with an outcome |

### Rules
- **Driver's video stops for more than 60 seconds:** the driver is **suspended automatically**, pending review.
- **Closing:**
  - A false alarm or warning lifts that suspension.
  - A ban or police case keeps the driver suspended.
  - A police case also puts the recordings on legal hold.
- **Recordings:** deleted after 30 days, unless on legal hold or the incident is still open.
- **Agents' own incidents:** an agent can never view or act on an incident they are part of.

**Stored:** `trusted_contacts`, `sos_incidents` (tracking token as a hash), `sos_locations` and `recordings`.

---

## 11. Navigation, maps and suggested fares

**Folder:** `src/navigation/`

| Method | Path | Who | What |
|---|---|---|---|
| POST | `/routes` | user | `{ from, to, vehicleType }`: turn-by-turn route from self-hosted Valhalla (car or motorcycle) |
| POST | `/fares/estimate` | user | `{ pickup, dropoff, vehicleType }`: `suggestedFare`, `minFare`, `maxFare` (70%/150%) and `fareOptions`: 4 quick picks, one step below the suggestion, the suggestion and two above (240 → 220, 240, 260, 280) |
| GET | `/places/search?q&lat&lng` | user | Our own landmarks first, then Photon (OpenStreetMap), limited to the region |
| GET | `/places/reverse?lat&lng` | user | Address for a map pin |
| GET / POST / DELETE | `/admin/landmarks` | ops | Local names OpenStreetMap doesn't know ("Saddar bus stop"). Audit-logged |

### Suggested fare
- **Car:** 100 + 45/km + 5/min, minimum 200 PKR.
- **Bike:** 40 + 22/km + 2/min, minimum 100 PKR.
- Rounded to 10 PKR.
- The rates live in `fare_config` and admins change them in module 17.
- It is only a suggestion; the rider still proposes the fare.

**Stored:** `fare_config` and `landmarks`.

---

## 12. Daily driver fee and payments

**Folder:** `src/fees/`

**Purpose:** no commission on fares. Each shift day (04:00 to 03:59 Pakistan time) the driver owes **8% of each completed ride, rounded per ride, until the day's cap**; rides after the cap are free. Paid afterwards, in the app; no advance balance.

| Vehicle | Rate | Daily cap |
|---|---|---|
| Motorbike (`bike`) | 8% | 200 PKR |
| Rickshaw | 8% | 300 PKR |
| Small car (`car`) | 8% | 400 PKR |
| Premium | 8% | 500 PKR |

Rates and caps live in `fee_config`; admins change them for a future day (module 16).

### Flow
1. A job at 04:05 bills the previous shift day: one bill per driver per day, with our reference (`FEE…`).
2. Once a day's dues are **2 days old**, the driver gets one alert a day, by SMS and push, until paid.
3. A day still unpaid when its **5th day** starts (the shift day is day 1) blocks going online, and the job takes blocked drivers offline. Finance can extend that date (module 16).
4. **Paying:** `POST /driver/fees/top-up` makes one checkout (`TOP…`) for every unpaid day. The app opens `checkoutUrl`. When the payment company confirms on the webhook, those days are marked paid and the driver is unblocked at once. Starting a new top-up cancels the older pending one, so the same days are never paid twice.

The payment company isn't chosen yet: a stand-in gives `https://pay.invalid/checkout/<ref>` and refuses to run in production.

### Endpoints

| Method | Path | Who | What |
|---|---|---|---|
| GET | `/driver/fees` | approved driver | `vehicleType`, `percent`, `dailyCap`, `ridesToday`, `earningsToday`, `feeToday`, `capReached`, unpaid days (each with `blocksAt`), `unpaidTotal`, `blocked`, `blocksInDays` |
| GET | `/driver/ranking` | approved driver | The Ranking screen: `tier` (`bronze`/`silver`/`gold`/`platinum`), `behaviourScore` (rating average), `ratings`, `cancelRate`, `completedRides`, `capStreak` (days in a row the cap was filled, today included once filled), `feeToday`, `dailyCap`. Tiers: Silver 50+ rides, ≥4.5, cancels ≤10%; Gold 200+, ≥4.7, ≤5%; Platinum 500+, ≥4.8, ≤3%. A badge only |
| POST | `/driver/fees/top-up` | approved driver (10 per 10 min) | `{ ref, amount, days, checkoutUrl }`. 409 `Nothing to pay` when nothing is owed |
| POST | `/webhooks/payments` | public, signed | Payment notice: `{ txnId, billRef, amount, paidAt }`; `billRef` is a top-up's `TOP…` (or one day's `FEE…`) |

### Webhook security
- **Signature:** HMAC-SHA256 of the raw body, compared in constant time.
- **Exact match:** the amount and reference must match exactly. A cancelled checkout that still took money is recorded as `not_unpaid` for finance to refund.
- **Repeats:** a repeated `txnId` changes nothing.
- **Record:** every notice is stored.

**Stored:** `fee_config`, `fee_bills` (with `due_extended_to` and waiver), `fee_topups`, `payment_events` and `fee_alerts`.

---

## 13. Push notifications and realtime

**Folders:** `src/push/` and `src/realtime/`

- **Push** (`PUT` / `DELETE /me/push-token`):
  - Registers the phone's Firebase install id, at most 5 per user.
  - Uses FCM HTTP v1. Ride requests and incoming calls use a loud high-priority channel.
  - The lock-screen text carries no personal data.
  - Events covered: new request, offer, accepted, trip updates, chat, call, SOS, suspended, fee alerts, approved or rejected.
- **Realtime socket** (Socket.IO at `/realtime`):
  - Server-to-phone only.
  - It authenticates with the access token and closes when the token expires.
- **Staff live events:**
  - The same events reach the dashboard through `/admin/sos/events`.
  - The stream re-checks the session every 30 seconds and ends when the session ends or the role is lost.

---

## 14. Device integrity and fake GPS

**Folder:** `src/integrity/`, plus `rides.service.ts`

- **Play Integrity:**
  - Checked at sign-in, where a failure only warns the rider.
  - Checked again when going online, where a failure blocks the driver.
  - The nonce is single-use and tied to the user.
- **Fake GPS:**
  - A driver location marked as mocked is refused and flagged in `fake_gps_flags`.
  - The staff alert is `driver.fake_gps`.
  - Ops see the 30-day count when reviewing a driver.
  - Automatic suspension for this is not built yet (deliberately skipped).

---

## 15. Staff: ops screens

**Folder:** `src/admin/ops.ts` (role `ops`; admin can too)

| Method | Path | What |
|---|---|---|
| GET | `/admin/trips?status&phone&from&to&page` | Trips, newest first. Filter by rider's or driver's phone and Pakistan dates. No phones in the list |
| GET | `/admin/trips/:id` | Full trip: both phones, car, times, cancel reason and note, both ratings (`rating`, `riderRating`), reports, **decrypted chat**, SOS links. Audit-logged |
| GET | `/admin/reports?status&page` | The report queue, oldest open first |
| POST | `/admin/reports/:id/close` | `{ resolution }`: what was found and done |
| POST | `/admin/drivers/:id/suspend` | `{ reason }`: offline at once, no going online, the driver is notified |
| POST | `/admin/drivers/:id/unsuspend` | `{ reason }`: lifts any suspension |

Staff can't act on their own driver account. Every reason is stored in the audit log.

---

## 16. Staff: finance screens

**Folder:** `src/fees/` (role `finance`; admin can too)

| Method | Path | What |
|---|---|---|
| GET | `/admin/fee-bills?status&phone&page` | Bills with the driver's name, `dueAt` and `blocking` |
| POST | `/admin/fee-bills/:id/extend` | `{ until, reason }`: push the block date out, at most 30 days ahead |
| POST | `/admin/fee-bills/:id/waive` | `{ reason }` |
| GET | `/admin/payments?outcome&billRef&page` | Payment notices (raw payload hidden) |
| GET | `/admin/revenue?from&to` | Per shift day and vehicle: billed, paid, waived, unpaid (at most 92 days) |

---

## 17. Staff: admin (settings, staff, audit log)

**Folder:** `src/admin/` (`settings.ts`, `staff.ts`, `audit.ts`); admins only

### Fees and fares form (`PUT /admin/settings/fees` and `/admin/settings/fares`)
- **Fee rate:** `vehicleType`, `percent` (1–30), `dailyCap` (PKR, 1–10,000), `effectiveFrom`.
- **Fare rates:** `vehicleType`, `base`, `perKm`, `perMin`, `minimum`, `effectiveFrom`.
- **Start date:** `effectiveFrom` must be a **future** shift day, so bills and fares already given never change.
- **Withdrawing:** an upcoming change can be withdrawn (`DELETE /admin/settings/:kind/:id`) until it starts.

### Add staff form (`POST /admin/staff`)
- **Fields:** `phone` and `role` (`safety`, `ops`, `finance` or `admin`).
- **Invite:** this starts a 24-hour invite. The person's first sign-in sets up their authenticator (module 2).
- **Other actions:**
  - change role (`PUT /admin/staff/:id/role`)
  - reset authenticator (`POST /admin/staff/:id/reset-authenticator`)
  - remove (`DELETE /admin/staff/:id`)
- **All of these sign the person out everywhere.**
- **Own account:** an admin can't change their own account.

### Audit log (`GET /admin/audit?phone&action&target&from&to&page`)
- Newest first, 100 a page.
- `action` is a prefix (e.g. `sos.`) and `target` is exact.
- The log can't be edited or deleted; a database trigger enforces this.

---

## 18. Common pieces

**Folder:** `src/common/`

| Piece | What |
|---|---|
| `FieldCipher` | AES-256-GCM encryption for sensitive fields (CNIC, chat, saved places) and keyed hashes |
| `image-meta.ts` | Strips location and device data from JPEG and PNG uploads; refuses damaged files |
| `google-auth.ts` | Service-account tokens for Play Integrity and FCM |
| `DocumentStorage` (`src/drivers/`) | R2: upload, read, delete, 60-second signed links |
| `LiveKit` (`src/sos/livekit.ts`) | Tokens for SOS video and trip calls |
| `config.ts` | Every environment variable is validated at start; a missing or weak one stops the app |

**Security headers:** helmet, no CORS (the dashboard reaches the API through its own proxy), and a rate limit of 100 requests a minute per IP, with stricter limits on sensitive routes. Set `TRUST_PROXY` so the real client IP is used.

---

## 19. Background jobs

| Job | When | What |
|---|---|---|
| Daily fees | 04:05 Pakistan time | Bill yesterday's shift, send unpaid alerts, take blocked drivers offline |
| SOS stream check | Every 15 s | Suspend a driver whose SOS video has been missing for more than 60 seconds |
| Recording purge | 04:30 Pakistan time | Delete recordings older than 30 days (not on legal hold, incident closed) |

---

## 20. Database tables

| Area | Tables |
|---|---|
| Accounts and sign-in | `users`, `otp_challenges`, `refresh_tokens`, `revoked_refresh_families` |
| Staff sign-in | `staff_sessions`, `staff_invites`, `mfa_totp`, `mfa_recovery_codes`, `mfa_failures` |
| Drivers | `driver_applications`, `driver_documents`, `driver_locations`, `fake_gps_flags` |
| Rides and trips | `ride_requests`, `ride_offers`, `trips`, `trip_ratings`, `trip_reports`, `trip_messages`, `trip_shares` |
| Profile | `saved_places`, `push_tokens` |
| Safety | `trusted_contacts`, `sos_incidents`, `sos_locations`, `recordings` |
| Money | `fee_config`, `fee_bills`, `payment_events`, `fee_alerts` |
| Maps | `fare_config`, `landmarks` |
| Oversight | `audit_log` (append-only) |

The schema is in `src/db/schema.ts` and the migrations are in `drizzle/`. Migrations run as a release step: `npx drizzle-kit migrate`.

---

## Not built yet

- **Real outside services:** the SMS provider, payment partner bill API, Firebase project, LiveKit server, R2 bucket and map tiles. The dev stand-ins refuse to start in production.
- **Fake-GPS auto-suspension:** deliberately skipped for now.
- **Running more than one backend server:** needs Redis first, for rate-limit counters, socket rooms, staff live events and the daily job lock.
