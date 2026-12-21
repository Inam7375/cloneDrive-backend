# Profiles: backend APIs

Everything the backend holds about **who someone is**: riders (customers), drivers, and staff. This covers name, gender, profile photo, the driver's vehicle details, driver ratings, and staff accounts.

How people sign in, and the full driver registration flow, are in [`authentication.md`](authentication.md). This file only goes over the profile parts again, briefly.

## Contents

1. [Who has which profile](#1-who-has-which-profile)
2. [Rider and driver: basic profile](#2-rider-and-driver-basic-profile)
3. [Profile photo](#3-profile-photo)
4. [Driver: vehicle and identity profile](#4-driver-vehicle-and-identity-profile)
5. [Ratings](#5-ratings)
6. [Staff profiles](#6-staff-profiles)
7. [Who can see what](#7-who-can-see-what)
8. [Endpoint summary](#8-endpoint-summary)

---

## 1. Who has which profile

```mermaid
flowchart LR
  U[users row<br/>phone, name, gender, photoAt, role] --> R[Rider<br/>role = user]
  U --> D[Driver<br/>role = user + approved application]
  U --> S[Staff<br/>role = safety / ops / finance / admin]
  D --> A[driver_applications<br/>CNIC, licence, vehicle]
  D --> DOC[driver_documents<br/>selfie, CNIC, vehicle photos...]
  D --> RT[trip_ratings<br/>stars from riders]
  U --> RR[rider_ratings<br/>stars from drivers]
```

- **One account per phone number.** A rider becomes a driver by getting a driver application approved. The app has one account with two modes.
- **Staff are `users` rows too**, with a staff role. They use only the dashboard, never the app.
- **All app endpoints below need the app's bearer token** (`Authorization: Bearer <access token>`). Every query uses the user id from the token, so nobody can read or change another person's profile by changing an id.

---

## 2. Rider and driver: basic profile

Code: `src/users/profile.ts`. Tests: `test/profile.e2e-spec.ts`.

### `GET /me/profile`

Returns the signed-in user's own profile.

```json
{
  "phone": "+923001234567", "name": "Ayesha Khan", "gender": "female", "email": null,
  "photoAt": "2026-12-01T10:00:00.000Z", "hasPassword": true,
  "termsVersion": "2026-12", "termsAcceptedAt": "2026-12-22T10:00:00.000Z", "termsAccepted": true, "currentTerms": "2026-12"
}
```

| Field | Meaning |
|---|---|
| `phone` | The phone number they signed in with. It cannot be changed here. |
| `name` | `null` until they set it. |
| `gender` | `male`, `female`, or `null` until set. |
| `photoAt` | When the profile photo was last set, or `null` if there is none. The app uses it to know whether to load the photo, and to refresh its cache. |
| `email` | Optional, not verified, never used to sign in. |
| `hasPassword` | `false` until a password is set (`POST /auth/password/set`). |
| `termsAccepted` | `true` when the accepted version is the current one (`currentTerms`). If `false`, the app shows the Terms step. |

### `PUT /me/profile`

```json
{ "name": "Ayesha Khan", "gender": "female" }
```

| Field | Rule |
|---|---|
| `name` | Required. 2–60 characters: letters in any script (Urdu names too), spaces, `.`, `'`, `-`. No digits or symbols. Can change any time. |
| `gender` | Optional. `male` or `female`. **Can be set only once.** It is needed for women-drivers-only rides, so a user cannot flip it later. |
| `email` | Optional. A valid address up to 254 characters, saved in lower case. `null` removes it; leaving it out keeps it. |

### `PUT /me/profile/location-sharing`

`{ "showToDrivers": false }`: the "Show your location to drivers" setting (`showLocationToDrivers` on the profile, default `true`). Off: on requests made after the change, drivers browsing see the pickup only to ~500 m and no address until the rider accepts one of them.

### `PUT /me/profile/terms`

`{ "version": "2026-12" }`: the sign-up Terms step. Only the current version is accepted (400 otherwise). Saves the version and time; returns the profile.

Any other field gives a 400, because the body is strict.

**Response:** the same shape as `GET /me/profile`.

**Errors:**

| Status | When |
|---|---|
| 400 | Bad name, bad gender, or an unknown field. |
| 409 `Gender can only be set once. Contact support to change it.` | Gender is already set to a different value. Sending the same value again is fine. |
| 409 `Gender must match your driver registration.` | The user has a driver application with a different gender. |

**Race safety:** the gender update only succeeds while gender is still empty. If two requests set it at the same moment, the second one gets the 409 instead of overwriting the first.

### Flow in the app

```mermaid
sequenceDiagram
  participant App
  participant API
  App->>API: GET /me/profile (at start)
  API-->>App: phone, name, gender, photoAt
  Note over App: Name or gender empty → profile screen prompts the user
  App->>API: PUT /me/profile {name, gender?}
  Note over App: gender is sent only while it is still null
  API-->>App: updated profile
```

**Mobile app:** `lib/core/session.dart` (`loadProfile`, `saveProfile`) and `lib/features/profile/profile_screen.dart`. Once gender is set, the app stops sending it.

**Dashboard:** does not use this endpoint. Staff see a driver's name and gender through the driver application (§4).

---

## 3. Profile photo

Code: `src/users/photos.ts`, `src/common/image-meta.ts`. Tests: `test/photos.e2e-spec.ts`, `src/common/image-meta.spec.ts`.

### `PUT /me/profile/photo`

A multipart upload with a single field named `file`.

| Rule | Value |
|---|---|
| Types | JPEG or PNG only. The server checks the file's real bytes, not its name or the header the client sends. |
| Size | At most 2 MB, 1 file, no other fields. |
| Rate limit | 10 uploads per 10 minutes. |
| Privacy | GPS location and camera/device data are removed before saving (JPEG keeps only the rotation tag; PNG loses its text and EXIF chunks). |
| Storage | Private object storage, at key `users/<userId>/photo`. A new upload replaces the old one. |

**Response:** `{ "photoAt": "2026-12-14T09:30:00.000Z" }`

**Errors:** 400 when there is no file · 413 when the file is too big · 415 when it is not JPEG or PNG · 429 when the upload limit is hit.

### `GET /me/profile/photo`

Returns the image bytes with `content-type: image/jpeg|png` and `cache-control: private, no-store`. Returns 404 if there is no photo.

### `DELETE /me/profile/photo`

Deletes the stored file and sets `photoAt` back to `null`. Returns 204.

### `GET /trips/:id/driver-photo`: the rider sees their driver

Returns the driver's **registration selfie**, not their profile photo. Staff compared that selfie against the driver's CNIC, so a driver cannot show someone else's face.

- Only the **rider of that trip** can fetch it.
- Only while the trip is **active**: `driver_assigned`, `driver_arrived` or `in_progress`.
- Any other case returns 404, so a caller cannot tell whether the trip exists.

### Who sees which photo

```mermaid
flowchart LR
  P[Profile photo] -->|only| Owner[The user themself]
  S[Driver selfie] -->|during an active trip| Rider[That trip's rider]
  S -->|application review| Ops[Staff: ops / admin]
  X[Rider's face] -.never.-> Driver[Drivers]
```

Drivers never see riders' photos. That is part of the women's-safety design.

### Integration

- **Mobile app:** `lib/core/session.dart` (`setPhoto`, `removePhoto`) and `lib/features/profile/profile_screen.dart` (add, change or remove the photo). The image is drawn by `lib/core/photo.dart` (`AuthedPhoto`), which fetches it with the bearer token. A normal image URL would not send the token. `lib/features/trip/trip_view.dart` shows the driver's selfie on the trip card (`/trips/$id/driver-photo`).
- **Dashboard:** does not show profile photos. Staff see the driver selfie inside the application documents (§4).

---

## 4. Driver: vehicle and identity profile

The full registration flow, with every field and error, is in [`authentication.md` §3](authentication.md#3-driver-registration-and-approval). This is the profile view of it.

Code: `src/drivers/`. Tests: `test/driver-registration.e2e-spec.ts`.

### What the driver profile holds

| Part | Fields |
|---|---|
| Identity | `fullName`, `gender` (must match `/me/profile` gender), `cnic` (encrypted at rest, unique), `licenseNumber` |
| Vehicle | `vehicleType` (`bike` / `rickshaw` / `car` / `premium`), `vehiclePlate`, `vehicleMake`, `vehicleModel`, `vehicleColor`, `vehicleYear` |
| Consent | `recordingConsent: true` (emergency recording) |
| Documents | `cnic_front`, `cnic_back`, `selfie`, `driving_license`, `vehicle_registration`, `vehicle_photo`, `police_certificate` (JPEG, PNG or PDF, at most 5 MB each) |
| Status | `draft` → `submitted` → `approved` / `rejected` |

### Driver's endpoints (app token)

| Method | Path | Does |
|---|---|---|
| GET | `/driver/application` | Returns their own application, its status and `missingDocuments`. |
| PUT | `/driver/application` | Saves the details (identity and vehicle). Only allowed in `draft` or `rejected`. |
| PUT | `/driver/application/documents/:type` | Uploads one document. 20 per minute. Only allowed in `draft` or `rejected`. |
| POST | `/driver/application/submit` | Sends it for review. Fails with 400 if any document is missing. |

**Changing the vehicle after approval:** not possible yet. Once an application is `submitted` or `approved`, both PUTs return 409 `Application is under review or already approved`. A new car currently needs staff help. There is no endpoint for it yet.

### Staff endpoints (dashboard session, role `ops` or `admin`)

| Method | Path | Does |
|---|---|---|
| GET | `/admin/driver-applications?status=&page=` | Lists applications. `status` defaults to `submitted`. |
| GET | `/admin/driver-applications/:userId` | The full profile, with the CNIC decrypted and the documents. Every view is written to the audit log. |
| POST | `/admin/driver-applications/:userId/approve` | Approves it. Audited. |
| POST | `/admin/driver-applications/:userId/reject` | Rejects it. Body `{ "reason": "5–500 chars" }`. Audited. |
| POST | `/admin/drivers/:id/suspend` | Takes a driver off the road. Body `{ "reason" }`. Audited. |
| POST | `/admin/drivers/:id/unsuspend` | Puts them back. Body `{ "reason" }`. Audited. |

Staff can never review their own application (403).

### What riders see of a driver (the "driver card")

During an offer or a trip, and in the rider's trip history, a rider sees only this:

```json
{
  "rating": { "average": 4.7, "count": 23, "cancelRate": 4 },
  "firstName": "Imran",
  "gender": "male",
  "vehicleType": "car",
  "vehicle": "White Suzuki Alto (2020)",
  "plate": "LEA-1234"
}
```

Riders never see the driver's phone, CNIC, licence or surname. The card is built by `driverCard()` in `src/rides/rides.service.ts`.

### Integration

- **Mobile app:** `lib/features/driver/registration_screen.dart` (the form and document uploads) and `lib/features/driver/driver_home.dart` (status, and the suspended or fee-blocked banners).
- **Dashboard:** `src/app/(staff)/drivers/page.tsx` (the list) and `src/app/(staff)/drivers/[userId]/page.tsx` (the review page: profile, documents, approve or reject, suspend or unsuspend).

---

## 5. Ratings

Code: `src/rides/ratings.service.ts`. Tests: `test/ratings.e2e-spec.ts`, `test/history.e2e-spec.ts`.

Riders rate drivers, and drivers rate riders, from 1 to 5 stars. The two are stored apart (`trip_ratings` and `rider_ratings`).

### `POST /trips/:id/rating`

```json
{ "stars": 5, "comment": "Safe driver, clean car" }
```

| Rule | Value |
|---|---|
| Who | That trip's rider (rates the driver) or driver (rates the rider). |
| When | Only once the trip is `completed`, and within **7 days** of it ending. |
| How often | Once per trip each. A second try gets 409 `You already rated this trip`. |
| `stars` | Required. A whole number from 1 to 5. |
| `comment` | Optional, up to 300 characters, trimmed. |

**Response:** `{ "stars": 5 }`

**Errors:** 400 for a bad body · 404 `No completed trip of yours to rate (rating closes 7 days after the trip)` · 409 when already rated.

### How the rating is shown

- **The driver's average** is shown wherever a driver card appears (offers, the current trip, history) as `rating: { average, count, cancelRate }`. It is rounded to 1 decimal. A driver with no ratings gets `{ average: null, count: 0, cancelRate: null }`, and the app shows them as "New".
- **The rider's average** reaches drivers only: on each ride request (`GET /driver/ride-requests` and the `ride.requested` / `ride.updated` events) and on the current trip, as `rider: { rating: {...} }`. No rider name or id comes with it.
- **`cancelRate`** is the % of their completed or cancelled trips in the last 90 days that they cancelled. A no-show counts against the rider, not the driver. `null` when they have no trips.
- **History** (`GET /trips/history`) shows `myRating` (the stars **this user gave** on that trip, or `null`) and `canRate`. Nobody ever sees the stars they got on a single trip, so neither side can work out who gave a low rating.
- **Staff** see each trip's stars and comment in `GET /admin/trips/:id` (role `ops` or `admin`). The dashboard page is `src/app/(staff)/trips/[id]/page.tsx`.

```mermaid
sequenceDiagram
  participant Rider as Rider app
  participant API
  participant Driver as Driver app
  Note over Rider,Driver: Trip completed
  Rider->>API: POST /trips/:id/rating {stars, comment?}
  API-->>Rider: {stars}
  Note over API: Saved to trip_ratings (one per trip)
  Rider->>API: Next ride: GET offers
  API-->>Rider: driver.rating {average, count}
  Driver->>API: POST /trips/:id/rating {stars, comment?}
  Note over API: Saved to rider_ratings (one per trip)
  Driver->>API: GET /trips/history?as=driver
  API-->>Driver: only the stars they gave
```

### Integration

- **Mobile app:** `lib/features/trip/rate_and_report.dart` (the stars, comment and Send rating). It opens after the rider confirms the trip, and again from history while `canRate` is true. The rating appears on offer and trip cards.
- **Dashboard:** shown read-only on the trip detail page. There is no endpoint for staff to edit or delete a rating.

**Not built yet:** a driver cannot see their own average anywhere in the app, because no endpoint returns it to them. If needed, add `GET /driver/rating`, which would return `RatingsService.of([me])`.

---

## 6. Staff profiles

Code: `src/auth/staff-auth.controller.ts`, `src/admin/staff.ts`. Tests: `test/staff-auth.e2e-spec.ts`, `test/admin-settings-staff.e2e-spec.ts`. How staff sign in is in [`authentication.md` §2](authentication.md#2-staff-sign-in-web-dashboard).

A staff profile is small: phone, name, role, and whether they have an authenticator set up. Staff have no photo and no gender field.

### `GET /staff/auth/me` (any staff session)

```json
{ "id": "6f1c…", "role": "ops", "name": "Bilal" }
```

The dashboard calls this on every page load (`src/components/staff.tsx`) to show the user's name and build the menu for their role.

### Admin: managing staff (role `admin` only)

| Method | Path | Body | Does |
|---|---|---|---|
| GET | `/admin/staff` | none | Lists all staff: `id`, `phone`, `name`, `role`, `authenticator` (set up or not), `inviteExpiresAt`, and their last sign-in. |
| POST | `/admin/staff` | `{ "phone": "+923…", "role": "safety\|ops\|finance\|admin" }` | Adds a staff member. They get a 24-hour invite: their first sign-in (SMS code) sets up their authenticator. |
| PUT | `/admin/staff/:id/role` | `{ "role" }` | Changes the role. Their sessions end at once. |
| POST | `/admin/staff/:id/reset-authenticator` | none | Removes their authenticator and gives them a new 24-hour invite. Their sessions end. |
| DELETE | `/admin/staff/:id` | none | Removes their staff role and ends their sessions. Returns 204. |

**Rules:**
- An admin cannot change or remove their own account (403), so nobody locks themselves out or grants themselves more access.
- Every change is written to the audit log (who did it, the target, details, and IP).
- `@Staff()` with no role listed means admin only. The admin role passes every staff check.

**Not built yet:** staff cannot change their own display name. The name comes from their `users` row.

**Dashboard:** `src/app/(staff)/staff/page.tsx` (add, change role, reset the authenticator, remove; each asks for confirmation first). **Mobile app:** not used.

---

## 7. Who can see what

| Data | Owner | Other riders/drivers | Staff |
|---|---|---|---|
| Phone | yes | **never** | `admin` on the staff list; ops on trip detail |
| Name | yes | driver's first name only, to their rider | yes |
| Gender | yes | driver's gender, to their rider | yes |
| Profile photo | yes | **never** | no |
| Driver selfie | yes | the rider, during an active trip only | `ops`/`admin` (audited) |
| CNIC / licence | via the application | **never** | `ops`/`admin` (decrypted, audited) |
| Vehicle | yes | the rider sees make, model, colour, year, plate | yes |
| Rating average + cancel rate | not yet (see §5) | riders see the driver's; drivers see the rider's | on trip detail |
| A single rating | only who gave it | **never** (not even who got it) | `ops`/`admin` |

---

## 8. Endpoint summary

| Method | Path | Who | Section |
|---|---|---|---|
| GET | `/me/profile` | app user | §2 |
| PUT | `/me/profile` | app user | §2 |
| GET | `/me/profile/photo` | app user | §3 |
| PUT | `/me/profile/photo` | app user (10 per 10 min) | §3 |
| DELETE | `/me/profile/photo` | app user | §3 |
| GET | `/trips/:id/driver-photo` | the trip's rider, active trip | §3 |
| GET | `/driver/application` | app user | §4 |
| PUT | `/driver/application` | app user | §4 |
| PUT | `/driver/application/documents/:type` | app user (20 per min) | §4 |
| POST | `/driver/application/submit` | app user | §4 |
| GET | `/admin/driver-applications` | ops / admin | §4 |
| GET | `/admin/driver-applications/:userId` | ops / admin (audited) | §4 |
| POST | `/admin/driver-applications/:userId/approve` | ops / admin | §4 |
| POST | `/admin/driver-applications/:userId/reject` | ops / admin | §4 |
| POST | `/admin/drivers/:id/suspend` | ops / admin | §4 |
| POST | `/admin/drivers/:id/unsuspend` | ops / admin | §4 |
| POST | `/trips/:id/rating` | the trip's rider or driver | §5 |
| GET | `/trips/history?as=rider\|driver` | app user | §5 |
| GET | `/admin/trips/:id` | ops / admin | §5 |
| GET | `/staff/auth/me` | any staff | §6 |
| GET | `/admin/staff` | admin | §6 |
| POST | `/admin/staff` | admin | §6 |
| PUT | `/admin/staff/:id/role` | admin | §6 |
| POST | `/admin/staff/:id/reset-authenticator` | admin | §6 |
| DELETE | `/admin/staff/:id` | admin | §6 |
