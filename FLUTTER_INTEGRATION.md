# KLONE: Flutter ↔ backend integration guide

**Audience:** the Flutter developer (`cloneDrive-mobileApp`)
**Answers:** `FLUTTER_API_AUDIT.md` (22 Dec 2026) and `BACKEND_UPDATE_REQUEST.md` (23 Dec 2026, see §0)
**Backend:** `main` after the `app-update-request` branch is merged
**Date:** 24 Dec 2026

The backend is the source of truth. Where the mock app and this guide differ, change the app. Every route here exists and has tests.

More detail lives in three files next to this one:
- [`authentication.md`](authentication.md): every sign-in route, step by step.
- [`profile.md`](profile.md): profile, photo, ratings, staff.
- [`MODULES.md`](MODULES.md): every module and its rules.

---

## 0. Answers to `BACKEND_UPDATE_REQUEST.md` (24 Dec 2026)

### 0.1 Fixed: staff phones can sign in to the app

Cause: the auth library asked every user with a dashboard authenticator for a TOTP code before issuing **any** token. App sign-in now uses a token service with no second factor. The authenticator stays required for the dashboard only (`/staff/auth/*`, cookie session). App bearer tokens still never open staff routes (401).

Covered routes: `/auth/password/set`, `/auth/password`, `/auth/otp/verify`, `/auth/firebase`, `/auth/token/refresh`. All of them go through the same token step. A test signs in an enrolled staff member with `/auth/password/set`, `/auth/password`, `/auth/otp/verify` and `/auth/token/refresh`, and calls `GET /me/profile` with the tokens. It's on the live server once this branch is merged into `main` (the deploy runs on every push to `main`).

### 0.2 Decisions (owner, 24 Dec 2026)

| Topic | Rule | Flutter |
|---|---|---|
| Passenger complete ride | **Driver completes, rider confirms.** No rider complete. | Remove passenger Complete ride. |
| Cash or online pay | **Cash only.** No payment route. | Hide the Pay for ride screen. |
| Prepaid or postpaid | **Postpaid.** No wallet APIs. | Rebuild wallet / start shift around `GET /driver/fees` (§10). |
| Lower the fare | **Allowed.** `PUT /rides/:id/fare` takes any whole PKR inside `minFare`..`maxFare`, up or down, while the request is open. The −5/+5 stepper is the app's. | Keep −5 and +5. |
| Cancel after start | **Not allowed.** Cancel only before `in_progress`. | Hide Cancel once the ride starts. |
| SOS timing | **API stays open from `driver_assigned`.** | You may hide the button until `in_progress`. |
| No-show wait | **5 minutes after Arrived** stays. Earlier: 409. | Show Report no-show with a countdown to 5:00. |
| Women-only | Kept. | Add the switch for women riders. |
| Map tiles | **Not chosen yet.** | OSM for development only (§7). |

### 0.3 New and changed routes

| Route | What |
|---|---|
| `GET /trips/:id` | **New.** One trip the caller rode or drove, any status. Same item as history (§12). 404 for anyone else. |
| `GET /trips/history?as=driver` | **Changed.** Each row now has `passenger: { firstName, rating }`. First name only, no phone. |
| `PUT /rides/:id/fare` | **Changed.** Up or down inside the band (was raise only). |
| `DELETE /me/push-token` | Body `{ "token": "…" }`, the same value you registered. 204. |
| `GET /driver/application` | Already returns `recordingConsentAt` (the time consent was given). Shape unchanged: `{ application, documents, missingDocuments }`. |

### 0.4 Timeouts (live numbers)

| What | Value |
|---|---|
| Open ride request | Expires **10 minutes** after it's created. Changing the fare restarts the 10 minutes. |
| Driver offers | No timer of their own: they live as long as the request. |
| No-show | Allowed **5 minutes** after the driver taps Arrived. |
| Rating | Within **7 days** of the trip ending. |
| Sign-in code (our SMS) | **2 minutes**, 5 tries, one new code a minute. |
| Access token | **15 minutes**. Refresh token: 30 days idle, 90 days at most. |
| Password lockout | 5 wrong tries lock the number for **15 minutes**. |
| SOS recording upload link | **15 minutes**. |

### 0.5 Production services

The live server runs with the development stand-ins (the OTP in the log is `DevSmsSender`). That's expected during integration and isn't meant for launch. Each one needs an account or keys from the owner before production; the backend refuses to start in production mode until they're set (§15). Flutter can integrate against the stand-ins now.

---

## 1. Answers to the audit's 10 decisions (§2)

| # | Topic | Decision (final) | What Flutter does |
|---|---|---|---|
| 1 | Sign-in | **Phone + password.** A code (our SMS or Firebase) only to create the account and for "Forgot password". | Keep the password screens. Use §4. |
| 2 | Launch city | **Islamabad, Rawalpindi, and Peshawar.** Pickups and drop-offs outside are refused (400). | Replace the Lahore mock places. |
| 3 | Driver money | **Postpaid, no wallet.** 8% of each completed ride until the daily cap, billed the next day at 04:05. Pay by in-app top-up. Reminder at 2 days old; blocked on the 5th day. | Remove the prepaid wallet, "start minimum" and wallet balance. Use `GET /driver/fees` (§10). |
| 4 | Daily caps | **Bike 200 · rickshaw 300 · small car 400 · premium 500 PKR.** Staff can change them; read them from `GET /driver/fees`, never hard-code. | Drop 220/260/350/450. |
| 5 | Vehicles | **Up to 4 vehicles**, even two of one type. **Built now** (§8). | Keep My vehicles / Add vehicle. |
| 6 | Fare band | **70%–150% of the suggested fare.** The server refuses anything outside (400). | Clamp the ±5 stepper to `minFare`/`maxFare`. Show the 4 `fareOptions`. |
| 7 | Ride end | **Driver taps Complete, rider taps Confirm.** The passenger cannot end the ride. **Cash only** at launch; no online fare payment. | Remove passenger "Complete ride" and the cash/online choice. |
| 8 | Cancel during trip | Cancel only **before** `in_progress`. | Hide Cancel once the ride starts. |
| 9 | Optional email | **Built.** `PUT /me/profile` accepts `email` (or `null` to remove it). | Keep the field. |
| 10 | Terms | **Built.** `PUT /me/profile/terms` stores the version and time. | Call it on Accept. |

Other answers:
- **SOS** works on any active trip: `driver_assigned`, `driver_arrived` and `in_progress`. Showing it only after the ride starts is the app's choice, but safety-wise we suggest showing it from the moment a driver is assigned.
- **Fee timing:** billed on **completed** rides only. Nothing is taken at accept, so there's nothing to refund on cancel.
- **`recordingConsent: true` stays required** in `PUT /driver/application`. Emergency recording is a safety rule. Add a consent checkbox to registration.

---

## 2. Basics

| Item | Value |
|---|---|
| Dev base URL | `http://<your-PC-LAN-IP>:3001` with the backend running locally (`npm run start:dev`). The Android emulator reaches the PC at `http://10.0.2.2:3001`. |
| Live base URL | Ask the owner (the VPS address). It's HTTPS. |
| Body | JSON, `Content-Type: application/json`. Uploads are `multipart/form-data` with one field named `file`. |
| Auth header | `Authorization: Bearer <accessToken>` on every signed-in call. |
| IDs | UUIDs. |
| Money | Whole PKR integers. |
| Times | ISO 8601 UTC strings (`2026-12-23T10:00:00.000Z`). Shift days are `YYYY-MM-DD`, Asia/Karachi, 04:00 to 04:00. |
| Unknown fields | Refused with 400. Send only the documented fields. |

### Errors

Every error has this shape:

```json
{ "statusCode": 409, "message": "Finish your current trip first", "error": "Conflict" }
```

Validation errors have `message` as an array of strings. Show `message` to the user; it's written for people.

| Code | Meaning | App should |
|---|---|---|
| 400 | Bad input | Show the message |
| 401 | Token missing, expired or revoked | Refresh once (§4.4), then sign in again |
| 403 | Not allowed (e.g. not an approved driver, fee-blocked) | Show the message |
| 404 | Not found, or not yours | Treat as gone |
| 409 | State conflict (already taken, wrong trip state) | Reload the screen's data |
| 429 | Too many tries | Show the message, wait |
| 503 | A service is down (maps, device check) | Retry later |

### Device ID

Make one random ID per install (8–128 chars of `A-Z a-z 0-9 _ -`), store it in secure storage, and send the same one on every sign-in call. Refresh tokens are bound to it.

### Token storage

Keep both tokens in `flutter_secure_storage`. The access token lives 15 minutes; the refresh token rotates on every use (§4.4).

---

## 3. Vehicle types and enums

| Flutter | API `vehicleType` |
|---|---|
| `motorbike` | `bike` |
| `rickshaw` | `rickshaw` |
| `simpleSmallCar` | `car` |
| `premiumAcCar` | `premium` |

Other enums the app needs:
- **Gender:** `male`, `female`. Set once.
- **Trip status:** `driver_assigned`, `driver_arrived`, `in_progress`, `completed`, `cancelled`.
- **Request cancel reasons:** `plans_changed`, `fare_wrong`, `other`.
- **Trip cancel reasons, rider:** `plans_changed`, `wrong_pickup`, `long_wait`, `other`.
- **Trip cancel reasons, driver:** see `MODULES.md` §5. `no_show` is set by the server through the `no_show` action.
- **Report categories:** `unsafe_driving`, `harassment`, `rude_behaviour`, `asked_more_money`, `wrong_vehicle_or_driver`, `pressured_to_cancel`, `other`.
- **Driver documents:** `cnic_front`, `cnic_back`, `selfie`, `driving_license`, `vehicle_registration`, `vehicle_photo` (required), `police_certificate` (optional).

---

## 4. Sign-in (phone + password)

Full detail: [`authentication.md`](authentication.md) §1.5. Phone numbers are `+923XXXXXXXXX`.

### 4.1 Create account

```mermaid
sequenceDiagram
  participant App
  participant API
  App->>API: POST /auth/otp/request {phone, deviceId}
  API-->>App: 202 {integrityNonce, ...} + SMS code
  App->>API: POST /auth/password/set {phone, code, password, deviceId, integrityToken}
  API-->>App: 200 {accessToken, refreshToken, deviceCheck}
  App->>API: PUT /me/profile/terms {version}
  App->>API: PUT /me/profile {name, gender, email?}
```

With Firebase instead of our SMS: `POST /auth/start {phone, deviceId}` for the nonce, sign in with Firebase on the phone, then `POST /auth/password/set {idToken, password, deviceId, integrityToken}`.

Password: 8 to 128 characters.

### 4.2 Sign in

`POST /auth/password` `{ phone, password, deviceId, integrityToken? }` → `200 { accessToken, refreshToken, deviceCheck }`.

- A wrong password and an unknown phone give the same 401 and take the same time.
- 5 wrong tries lock that phone for 15 minutes (429).

### 4.3 Forgot password

Same as 4.1: a fresh code, then `POST /auth/password/set`. It replaces the password and **signs out every other device**.

### 4.4 Refresh and sign out

- `POST /auth/token/refresh` `{ refreshToken }` → a **new pair**. Save both at once. Using an old refresh token again signs out all devices (theft protection), so never refresh twice in parallel: queue requests behind one refresh.
- `POST /auth/logout` `{ refreshToken }` → 204.
- Optional: `GET /auth/sessions`, `DELETE /auth/sessions/:sessionId`.

### 4.5 Play Integrity

`integrityToken` is optional at sign-in (riders are only warned; `deviceCheck` says `passed`/`failed`/`unavailable`). Drivers need a fresh one to **go online** (§9.1).

---

## 5. Profile and settings

| Method | Path | Body | Notes |
|---|---|---|---|
| GET | `/me/profile` | | See below |
| PUT | `/me/profile` | `{ name, gender?, email? }` | `email: null` removes it. Gender only from unset to set. |
| PUT | `/me/profile/terms` | `{ version: "2026-12" }` | Use `currentTerms` from GET. |
| PUT | `/me/profile/location-sharing` | `{ showToDrivers: true }` | The "Show your location to drivers" switch |
| GET | `/me/rating` | | **New.** Own Behaviour Score and cancel % |
| GET / PUT / DELETE | `/me/profile/photo` | multipart `file` (PUT) | JPEG or PNG, 2 MB |
| GET / PUT | `/me/places` | | Saved places (home, work, other) |
| GET | `/me/places/recent` | | Recent pickups and drop-offs |
| GET / PUT | `/me/trusted-contacts` | `[{ name, phone }]` (a plain array, replaces the list) | Up to 5. They get an SMS with a tracking link when SOS starts. |
| PUT / DELETE | `/me/push-token` | `{ token }` on both | The phone's Firebase Installation ID (FID), the value the backend sends pushes to. DELETE takes the same token. 204. |

`GET /me/profile`:

```json
{
  "phone": "+923001234567",
  "name": "Ayesha Khan",
  "gender": "female",
  "email": "ayesha@example.com",
  "photoAt": "2026-12-01T10:00:00.000Z",
  "hasPassword": true,
  "termsVersion": "2026-12",
  "termsAcceptedAt": "2026-12-01T10:00:00.000Z",
  "showLocationToDrivers": true,
  "termsAccepted": true,
  "currentTerms": "2026-12"
}
```

If `termsAccepted` is false, show the Terms screen before anything else.

`GET /me/rating` (new):

```json
{
  "asRider": { "average": 4.8, "count": 12, "cancelRate": 4 },
  "asDriver": { "average": null, "count": 0, "cancelRate": null }
}
```

`average: null` means no ratings yet ("New"). `cancelRate` is a percentage over the last 90 days. Use `asRider` for the passenger drawer.

---

## 6. Driver registration (first vehicle)

| Method | Path | Body |
|---|---|---|
| GET | `/driver/application` | |
| PUT | `/driver/application` | details below |
| PUT | `/driver/application/documents/:type` | multipart `file` (JPEG, PNG or PDF, 5 MB) |
| POST | `/driver/application/submit` | |

`PUT /driver/application`:

```json
{
  "vehicleType": "car",
  "fullName": "Ali Raza",
  "gender": "male",
  "cnic": "12345-1234567-1",
  "licenseNumber": "LHR-123",
  "vehiclePlate": "LEA 1234",
  "vehicleMake": "Suzuki",
  "vehicleModel": "Cultus",
  "vehicleColor": "White",
  "vehicleYear": 2020,
  "recordingConsent": true
}
```

`GET /driver/application`:

```json
{
  "application": {
    "userId": "…",
    "status": "draft | submitted | approved | rejected",
    "vehicleType": "car",
    "fullName": "Ali Raza",
    "gender": "male",
    "cnicMasked": "*********4567",
    "licenseNumber": "LHR-123",
    "vehiclePlate": "LEA 1234",
    "vehicleMake": "Suzuki",
    "vehicleModel": "Cultus",
    "vehicleColor": "White",
    "vehicleYear": 2020,
    "activeVehicleId": "…",
    "vehicleLockedUntil": null,
    "rejectionReason": null,
    "rejectedDocuments": null,
    "suspendedAt": null,
    "submittedAt": "…",
    "reviewedAt": "…"
  },
  "documents": [{ "type": "cnic_front", "contentType": "image/jpeg", "sizeBytes": 81234, "uploadedAt": "…" }],
  "missingDocuments": ["selfie"]
}
```

`application` is `null` before the first save. A rejected application can be edited and re-submitted; `rejectedDocuments` lists what to upload again.

When staff approve it, the app gets a `driver.approved` event, and the application's vehicle becomes the driver's first, active vehicle.

---

## 7. Maps, places and fares

| Method | Path | Body / query |
|---|---|---|
| GET | `/places/search` | `?q=f-7 markaz&lat=33.72&lng=73.05` |
| GET | `/places/reverse` | `?lat=33.72&lng=73.05` |
| POST | `/routes` | `{ from:{lat,lng}, to:{lat,lng}, vehicleType }` |
| POST | `/fares/estimate` | `{ pickup:{lat,lng}, dropoff:{lat,lng}, vehicleType }` |

`POST /fares/estimate`:

```json
{
  "distanceKm": 8.0,
  "durationMin": 15,
  "suggestedFare": 540,
  "minFare": 380,
  "maxFare": 810,
  "fareOptions": [500, 540, 580, 620],
  "shape": "encoded polyline"
}
```

- Clamp the stepper to `minFare`..`maxFare`. Any whole number in the band is accepted, so a ±5 step is fine.
- `fareOptions` are the 4 quick picks around the suggested fare.

**Map tiles are not provided by the backend yet.** Until the owner picks a tile provider, use OpenStreetMap's standard tiles for development only (`https://tile.openstreetmap.org/{z}/{x}/{y}.png`, attribution "© OpenStreetMap contributors"). Their policy doesn't allow heavy production use.

---

## 8. Driver vehicles (new)

Up to **4 vehicles** per driver, including two of the same type. The first comes from the approved application. Extra ones are added here and reviewed by staff one by one.

| Method | Path | Body | Result |
|---|---|---|---|
| GET | `/driver/vehicles` | | The list below |
| POST | `/driver/vehicles` | vehicle | 201, a `draft` vehicle. Approved drivers only (else 403). 409 at 4 vehicles or a repeated plate. |
| PUT | `/driver/vehicles/:id` | vehicle | Only `draft` or `rejected`; editing a rejected one makes it `draft` again |
| PUT | `/driver/vehicles/:id/documents/:type` | multipart `file` | `type` is `vehicle_registration` or `vehicle_photo` |
| POST | `/driver/vehicles/:id/submit` | | `draft`/`rejected` → `pending`. 400 if a document is missing. |
| PUT | `/driver/active-vehicle` | `{ vehicleId }` | Pick an approved vehicle. Must be offline and not locked. |

Vehicle body:

```json
{ "vehicleType": "bike", "plate": "RIR 77", "make": "Honda", "model": "CD 70", "color": "Red", "year": 2022 }
```

`GET /driver/vehicles`:

```json
{
  "max": 4,
  "activeVehicleId": "veh-1",
  "lockedUntil": "2026-12-23T23:00:00.000Z",
  "vehicles": [
    {
      "id": "veh-1",
      "driverId": "…",
      "status": "draft | pending | approved | rejected",
      "vehicleType": "car",
      "plate": "LEA 1234",
      "make": "Suzuki",
      "model": "Cultus",
      "color": "White",
      "year": 2020,
      "rejectionReason": null,
      "rejectedDocuments": null,
      "submittedAt": "…",
      "reviewedAt": "…",
      "createdAt": "…",
      "updatedAt": "…",
      "documents": [{ "type": "vehicle_registration", "uploadedAt": "…" }],
      "missingDocuments": [],
      "selected": true
    }
  ]
}
```

**The lock:** going online starts the shift and locks the active vehicle until 04:00 (`lockedUntil`). Until then `PUT /driver/active-vehicle` answers 409 "You can change it after 4:00 AM". This keeps one vehicle type, and one fee cap, per shift day.

Events: `driver.vehicle` `{ id, status, rejectionReason }` when staff approve or reject it.

---

## 9. Driver: online, requests, offers

### 9.1 Going online

1. `GET /driver/integrity-nonce` → `{ nonce }`.
2. Get a Play Integrity token for that nonce.
3. `PUT /driver/location` `{ lat, lng, online: true, mocked, integrityToken }`.
4. Then every ~10 s: `PUT /driver/location` `{ lat, lng, online: true, mocked }` (no token needed while online).
5. To stop: `{ lat, lng, online: false }`.

Refusals (403): not approved, suspended, fee-blocked, fake GPS (`mocked: true`), failed device check. Show the message.

While the driver has an active trip, each location update is also pushed to the rider as `trip.location` (§12).

### 9.2 Requests

| Method | Path | Body |
|---|---|---|
| GET | `/driver/ride-requests` | | 
| POST | `/driver/ride-requests/:id/offers` | `{ amount }`: the rider's fare to accept, or a higher ask |
| POST | `/driver/ride-requests/:id/ignore` | **New.** 204. That driver stops seeing the request. |
| POST | `/driver/ride-requests/:id/counter` | `{ accept: true \| false }`: answer the rider's counter |

A request as drivers see it (list item and `ride.requested` event):

```json
{
  "id": "req-1",
  "vehicleType": "car",
  "womenOnly": false,
  "autoMatch": false,
  "exactPickup": true,
  "pickupLat": 33.7213, "pickupLng": 73.0571, "pickupAddress": "F-7/2, Islamabad",
  "dropoffLat": 33.6938, "dropoffLng": 73.0652, "dropoffAddress": "Blue Area, Islamabad",
  "offeredFare": 500,
  "suggestedFare": 540,
  "distanceKm": 1.6,
  "expiresAt": "…",
  "rider": { "firstName": "Sara", "rating": { "average": 4.8, "count": 12, "cancelRate": 4 } }
}
```

If the rider turned location sharing off (`exactPickup: false`), the pickup is rounded to ~500 m and `pickupAddress` is `null` until the rider accepts this driver.

Offer answer: `{ id, amount, status }`. With auto-match on and `amount` equal to the rider's fare, the trip starts at once: `{ ..., status: "accepted", tripId }`.

---

## 10. Driver fees (postpaid)

| Method | Path | Body |
|---|---|---|
| GET | `/driver/fees` | |
| POST | `/driver/fees/top-up` | none: pays all unpaid days |

`GET /driver/fees`:

```json
{
  "shiftDate": "2026-12-23",
  "vehicleType": "car",
  "percent": 8,
  "dailyCap": 400,
  "ridesToday": 3,
  "earningsToday": 1800,
  "feeToday": 144,
  "capReached": false,
  "unpaidBills": [{ "id": "…", "shiftDate": "2026-12-21", "fee": 400, "createdAt": "…", "dueExtendedTo": null, "blocksAt": "…" }],
  "unpaidTotal": 400,
  "blocked": false,
  "blocksInDays": 3
}
```

`POST /driver/fees/top-up` → `{ ref, amount, days, checkoutUrl }`. Open `checkoutUrl` in a browser tab. **Dev uses a stand-in** (`https://pay.invalid/checkout/…`), because no payment company is chosen yet. Production top-up can't ship until one is.

Screens: "Today 144 of 400" from `feeToday`/`dailyCap`; a banner when `unpaidTotal > 0`; a block screen when `blocked`.

Events: `fees.unpaid` `{ unpaidTotal, bills, blocksInDays }`, `fees.paid` `{ billRef }`.

### Ranking

`GET /driver/ranking` → `{ tier, behaviourScore, ratings, cancelRate, completedRides, capStreak, feeToday, dailyCap }`. `tier` is `bronze`, `silver`, `gold` or `platinum`.

---

## 11. Rider: booking and haggling

| Method | Path | Body |
|---|---|---|
| POST | `/rides` | below |
| GET | `/rides/current` | **New.** The open request after a restart or reinstall; 404 if none |
| GET | `/rides/:id` | |
| POST | `/rides/:id/offers/:offerId/accept` | |
| POST | `/rides/:id/offers/:offerId/counter` | `{ amount }`, once per driver, between your fare and their ask |
| POST | `/rides/:id/offers/:offerId/decline` | |
| PUT | `/rides/:id/fare` | `{ offeredFare }`: change the fare for everyone, up or down inside the band |
| POST | `/rides/:id/cancel` | `{ reason?, note? }` |

`POST /rides`:

```json
{
  "vehicleType": "car",
  "womenOnly": false,
  "autoMatch": false,
  "pickup": { "lat": 33.7213, "lng": 73.0571, "address": "F-7/2, Islamabad" },
  "dropoff": { "lat": 33.6938, "lng": 73.0652, "address": "Blue Area, Islamabad" },
  "offeredFare": 500
}
```

- `womenOnly` is for women riders only (gender must be `female`). Add the switch to the fare screen.
- One open request at a time (409). A request expires after 10 minutes if nobody is accepted.

`GET /rides/:id` and `GET /rides/current`:

```json
{
  "id": "req-1",
  "status": "open",
  "vehicleType": "car",
  "offeredFare": 500,
  "suggestedFare": 540,
  "minFare": 380,
  "maxFare": 810,
  "fareOptions": [500, 540, 580, 620],
  "autoMatch": false,
  "womenOnly": false,
  "expiresAt": "…",
  "pickupLat": 33.7213, "pickupLng": 73.0571, "pickupAddress": "F-7/2, Islamabad",
  "dropoffLat": 33.6938, "dropoffLng": 73.0652, "dropoffAddress": "Blue Area, Islamabad",
  "offers": [
    {
      "id": "offer-1",
      "amount": 560,
      "status": "pending",
      "counterAmount": null,
      "counterStatus": null,
      "createdAt": "…",
      "arrivalMinutes": 6,
      "driver": {
        "firstName": "Ali",
        "gender": "male",
        "rating": { "average": 4.9, "count": 40, "cancelRate": 3 },
        "vehicleType": "car",
        "vehicle": "White Suzuki Cultus (2020)",
        "plate": "LEA 1234"
      }
    }
  ]
}
```

- `arrivalMinutes` is the driver's ETA to the pickup (`etaMinutes` in the audit).
- There's no driver photo on offer cards. Riders see the driver's registration selfie only during an active trip: `GET /trips/:id/driver-photo` returns the image bytes.
- `counterStatus` is `pending` or `declined`.

Events on this screen: `ride.offer` (new or updated offer, same shape as one item in `offers` plus `rideRequestId`), `ride.counter_declined`, `ride.accepted` (after auto-match or a driver accepting your counter).

---

## 12. Trips

| Method | Path | Who | Body |
|---|---|---|---|
| GET | `/trips/current` | both | → `{ trip }`, or `{ trip: null }` |
| GET | `/trips/history?as=rider\|driver&page=1` | both | 20 a page, `{ hasMore, trips }` |
| GET | `/trips/:id` | both | **New.** One trip (Trip details), same item shape |
| POST | `/trips/:id/arrive` | driver | |
| POST | `/trips/:id/start` | driver | |
| POST | `/trips/:id/complete` | driver | |
| POST | `/trips/:id/confirm` | rider | after `completed` |
| POST | `/trips/:id/no_show` | driver | 5 min after arriving |
| POST | `/trips/:id/cancel` | both | `{ reason?, note? }`, before `in_progress` |
| POST | `/trips/:id/rating` | both | `{ stars: 1-5, comment? }`, once, within 7 days |
| POST | `/trips/:id/report` | both | `{ category, details }`; `details` optional for `pressured_to_cancel` |
| GET / POST | `/trips/:id/messages` | both | Chat (app screen to come) |
| POST | `/trips/:id/call`, `/trips/:id/call/end` | both | LiveKit calls; stand-in in dev |
| POST | `/trips/:id/share` | rider | Share-trip link |

`GET /trips/current`:

```json
{
  "trip": {
    "id": "trip-1",
    "role": "rider",
    "status": "driver_assigned",
    "agreedFare": 540,
    "riderConfirmedEnd": false,
    "cancelledBy": null,
    "cancelReason": null,
    "arrivedAt": null, "startedAt": null, "endedAt": null,
    "pickup": { "lat": 33.7213, "lng": 73.0571, "address": "F-7/2, Islamabad" },
    "dropoff": { "lat": 33.6938, "lng": 73.0652, "address": "Blue Area, Islamabad" },
    "driver": {
      "firstName": "Ali", "gender": "male", "vehicleType": "car",
      "vehicle": "White Suzuki Cultus (2020)", "plate": "LEA 1234",
      "rating": { "average": 4.9, "count": 40, "cancelRate": 3 }
    },
    "driverLocation": { "lat": 33.73, "lng": 73.058, "updatedAt": "…" }
  }
}
```

- `driverLocation` is only in the rider's view. **New:** it also arrives live as `trip.location` `{ tripId, lat, lng, at }` every time the driver's phone reports (~10 s), so the map moves without polling.
- In the driver's view, `rider` is `{ firstName, rating }` (**new:** `firstName`, first name only).
- Fare field is `agreedFare` (the audit called it `fare`).

History item and `GET /trips/:id`:

```json
{
  "id": "trip-1",
  "role": "driver",
  "status": "completed",
  "cancelledByMe": false,
  "cancelReason": null,
  "agreedFare": 540,
  "vehicleType": "car",
  "pickupAddress": "F-7/2, Islamabad",
  "dropoffAddress": "Blue Area, Islamabad",
  "pickup": { "lat": 33.7213, "lng": 73.0571, "address": "F-7/2, Islamabad" },
  "dropoff": { "lat": 33.6938, "lng": 73.0652, "address": "Blue Area, Islamabad" },
  "createdAt": "…", "arrivedAt": "…", "startedAt": "…", "endedAt": "…",
  "reported": false,
  "myRating": null,
  "canRate": true,
  "passenger": { "firstName": "Sara", "rating": { "average": 4.8, "count": 12, "cancelRate": 4 } }
}
```

- `role: "rider"` rows have `driver` (the driver card) instead of `passenger`.
- `myRating` is the stars **you** gave on that trip, never the ones you got.

`trip.updated` event: `{ id, status, riderConfirmedEnd, cancelledBy: "rider" | "driver" | null, cancelReason }`. When the other side cancelled, ask "Were you pressured to cancel?" and send `POST /trips/:id/report {category: "pressured_to_cancel"}` on yes.

---

## 13. Safety, support

| Method | Path | Body |
|---|---|---|
| POST | `/sos` | `{ tripId, lat, lng }` |
| POST | `/sos/:id/location` | `{ lat, lng }`, every few seconds |
| POST | `/sos/:id/safe` | "I'm safe": the incident stays open until staff close it |
| POST | `/sos/:id/stream-token` | Driver camera (LiveKit; stand-in in dev) |
| POST | `/sos/:id/recordings` | `{ contentType, sizeBytes }` → a 15-minute upload link straight to R2. `contentType`: `video/mp4`, `video/webm`, `audio/mp4`, `audio/webm`, `audio/aac`; up to 200 MB. |
| GET / POST | `/me/support` | `{ text }`: support chat |

Events: `sos.started` `{ incidentId }`, `sos.closed` `{ incidentId }`, `support.reply` `{ id, text, at }`, `driver.suspended` `{ reason }`.

---

## 14. Realtime (Socket.IO)

```dart
final socket = IO.io(baseUrl, IO.OptionBuilder()
  .setPath('/realtime')
  .setTransports(['websocket'])
  .setAuth({'token': accessToken})
  .build());
socket.on('ready', (_) { /* connected */ });
```

- The server only sends; the app acts through HTTP.
- The socket closes when the access token expires. Refresh, then reconnect with the new token.
- Every event below also goes as a push notification when the app is in the background, except `trip.location`.

| Event | To | Payload |
|---|---|---|
| `ready` | you | connected |
| `ride.requested` | nearby drivers | a request (§9.2) |
| `ride.updated` | nearby drivers | the request after the rider raised the fare |
| `ride.closed` | drivers | `{ rideRequestId }`: taken, cancelled, or this driver was declined |
| `ride.offer` | rider | an offer (§11) |
| `ride.counter` | driver | `{ rideRequestId, offerId, amount }` |
| `ride.counter_declined` | rider | `{ rideRequestId, offerId }` |
| `ride.accepted` | the side that didn't tap accept | the trip row |
| `trip.updated` | both | §12 |
| `trip.location` | rider | `{ tripId, lat, lng, at }` (**new**) |
| `chat.message` | other side | `{ id, text, mine: false, from, tripId, … }` |
| `call.incoming`, `call.ended` | other side | `{ tripId, from }` |
| `sos.started`, `sos.closed` | both | `{ incidentId }` |
| `support.reply` | user | `{ id, text, at }` |
| `driver.approved`, `driver.rejected` | driver | `{ status, rejectionReason }` (**now also on the socket**) |
| `driver.vehicle` | driver | `{ id, status, rejectionReason }` (**new**) |
| `driver.suspended` | driver | `{ reason }` |
| `fees.unpaid` | driver | `{ unpaidTotal, bills, blocksInDays }` |
| `fees.paid` | driver | `{ billRef }` |

The audit's names that differ: `driver.request` is `ride.requested`; "fee blocked" is `fees.unpaid` with `blocksInDays: 0` (and `GET /driver/fees` → `blocked: true`).

---

## 15. Dev stand-ins

| Service | Dev behaviour | Production |
|---|---|---|
| SMS | The code is printed in the backend log | Needs an SMS provider |
| Firebase sign-in | Works once `FIREBASE_PROJECT_ID` is set | Same |
| R2 (photos, documents) | **Connected** (real bucket) | Same |
| Payments | `pay.invalid` checkout link | Needs a payment company |
| Push (FCM) | Logged, not sent | Needs `FCM_CREDENTIALS` |
| LiveKit (calls, SOS video) | Fake tokens | Needs LiveKit keys |
| Play Integrity | Fake decoder accepts test tokens | Needs Google credentials |
| Maps (routes, search) | Needs Valhalla and Photon URLs in `.env` | Same |
| Map tiles | Not provided | Owner to choose |

The backend refuses to start in production mode while a stand-in is still in use.

---

## 16. Integration order

1. Sign-in, refresh, sign-out (§4) and the error handler (§2).
2. Profile, terms, photo (§5).
3. Driver registration (§6) and vehicles (§8).
4. Places, fares, routes (§7).
5. Rider booking and haggling (§11), with `GET /rides/current` on app start.
6. Driver online, requests, offers (§9).
7. Trip screens and actions (§12), with the socket (§14).
8. History, rating, reports.
9. Fees and ranking (§10).
10. SOS, contacts, support (§13).

**Still disabled in the app:** online fare payment (cash only), Call / Message screens and Share trip until those screens are built (the APIs exist), real top-up until a payment company is chosen.
