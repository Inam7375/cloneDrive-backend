# Authentication

This document covers the first three backend modules (see `MODULES.md`):

1. **Rider and driver sign-in**: the mobile app.
2. **Staff sign-in**: the web dashboard.
3. **Driver registration and approval**: how a signed-in user becomes a driver.

For each module it lists every API endpoint, draws the user flow, and says how the mobile app (Flutter, `Mobile App/`) and the web dashboard (Next.js, `Web Dashboard/`) use it.

**Base URL:** the API runs at `API_URL` (e.g. `https://api.example.pk`).
- The **app** calls it directly.
- The **dashboard** never calls it from the browser. The browser calls `/api/...` on the dashboard's own site, and the dashboard server forwards the request (see 2.4).

**Errors:** every error has the same shape: `{ "statusCode": 401, "message": "Invalid or expired code", "error": "Unauthorized" }`. A failed validation is a 400 whose `message` explains which field is wrong.

---

## Contents

1. [Rider and driver sign-in (mobile app)](#1-rider-and-driver-sign-in-mobile-app)
2. [Staff sign-in (web dashboard)](#2-staff-sign-in-web-dashboard)
3. [Driver registration and approval](#3-driver-registration-and-approval)
4. [Endpoint summary](#4-endpoint-summary)

---

## 1. Rider and driver sign-in (mobile app)

There are no passwords and no separate sign-up.
- The user enters their phone number and gets an SMS code. The first time a number verifies a code, the account is created; after that the same flow signs them in.
- Riders and drivers sign in the same way. Driver features unlock only after the driver application is approved (section 3).

### 1.1 User flow

```mermaid
flowchart TD
    A[Open app] --> B{Tokens saved on this phone?}
    B -- yes --> H[Home: rider or driver mode]
    B -- no --> C[Sign-in screen: enter phone number]
    C --> D[POST /auth/otp/request]
    D --> E[SMS with 6-digit code, valid 2 min]
    E --> F[Enter code]
    F --> G[POST /auth/otp/verify<br/>+ Play Integrity token]
    G -- wrong / expired code --> F
    G -- ok: account created on first sign-in --> T[Save access + refresh token<br/>in Keystore / Keychain]
    T --> W{deviceCheck = failed?}
    W -- yes --> X[Show warning banner<br/>rider can ride, driver can't go online]
    W -- no --> H
    X --> H
    H --> R[Every API call: Authorization: Bearer access token]
    R -- 401: access token expired --> S[POST /auth/token/refresh]
    S -- new pair --> R
    S -- refused: reused or revoked --> C
    H --> L[Sign out: DELETE /me/push-token, then POST /auth/logout]
    L --> C
```

### 1.2 Endpoints

#### `POST /auth/otp/request` (public)

Sends a sign-in code by SMS.

Request:
```json
{ "phone": "03001234567", "deviceId": "Xk3...32 random chars" }
```

| Field | Rules |
|---|---|
| `phone` | Pakistani mobile: `03XXXXXXXXX`, `923XXXXXXXXX` or `+923XXXXXXXXX` (spaces and dashes allowed). Stored as `+923XXXXXXXXX` |
| `deviceId` | 8–128 characters `A-Z a-z 0-9 _ -`, random per app install |

Response `202`:
```json
{ "expiresInSeconds": 120, "integrityNonce": "..." }
```

**Rules:**
- **Same answer for every number:** whether or not the number has an account, so the endpoint can't be used to find users.
- **Rate limits:** at most 1 code a minute and 5 an hour per number, and 10 an hour per device (429 above that). A new code replaces any earlier one.

#### `POST /auth/otp/verify` (public)

Checks the code. Creates the account on first sign-in, then issues tokens.

Request:
```json
{ "phone": "03001234567", "deviceId": "Xk3...", "code": "123456", "integrityToken": "..." }
```

| Field | Rules |
|---|---|
| `code` | 6 digits |
| `integrityToken` | Optional. The Play Integrity verdict for the `integrityNonce` from the request step |

Response `200`:
```json
{ "accessToken": "eyJ...", "refreshToken": "...", "deviceCheck": "passed" }
```

**Rules:**
- **Tokens:** `accessToken` lasts 15 minutes. `refreshToken` lasts 30 days, rotates on every use, and expires for good after 90 days.
- **`deviceCheck`:** `passed`, `failed` or `unavailable`. It never blocks sign-in: riders are only warned, and drivers are checked again when they go online.
- **Using the code:** it works once, only on the device that asked for it, with 5 guesses. Wrong, expired or used codes get `401 Invalid or expired code`.

#### Firebase phone sign-in (replaces the two OTP calls once the app uses it)

Firebase sends the SMS and checks the code inside the app. The backend never sees the code: it only checks Firebase's proof and then signs the user in exactly as `otp/verify` does (same account, tokens, device binding and device check). Code: `src/auth/firebase-auth.service.ts`. Tests: `test/firebase-auth.e2e-spec.ts`.

```mermaid
sequenceDiagram
  participant App
  participant API as Our backend
  participant FB as Firebase
  App->>API: POST /auth/firebase/start {phone, deviceId}
  API-->>App: {integrityNonce}
  App->>FB: verifyPhoneNumber(+92…)
  FB-->>App: SMS code (Firebase sends it)
  App->>FB: code typed → signInWithCredential
  FB-->>App: Firebase ID token
  App->>API: POST /auth/firebase {idToken, deviceId, integrityToken}
  API-->>App: {accessToken, refreshToken, deviceCheck}
  Note over App: sign out of Firebase; from here only our tokens are used
```

**`POST /auth/firebase/start`** (public). Body `{ "phone": "03001234567", "deviceId": "..." }`, same rules as `otp/request`. Response `200 { "integrityNonce": "..." }`. Sends nothing.

**`POST /auth/firebase`** (public). Body `{ "idToken": "<Firebase ID token>", "deviceId": "...", "integrityToken": "..." }` (`integrityToken` optional). Response `200`, same as `otp/verify`.

The token is accepted only if all of these hold, otherwise `401 Invalid or expired sign-in. Request a new code.`:
- Signed with Google's current Firebase key (RS256), for **our** project (`aud` = `FIREBASE_PROJECT_ID`, `iss` = `https://securetoken.google.com/<project>`), not expired.
- `firebase.sign_in_provider` is `phone`.
- The code was typed **in the last 5 minutes** (`auth_time`). A Firebase token lives an hour; that window is not ours.
- **Used once.** A copied token can't be traded again (stored as an HMAC, kept 1 hour).
- `phone_number` is a Pakistani mobile number (`401 Only Pakistani mobile numbers can sign in`).

`503 Firebase sign-in is not set up on this server` when `FIREBASE_PROJECT_ID` is unset. Rate limit: 30 calls per 10 minutes per IP on each route; Firebase limits SMS per number on its side.

#### `POST /auth/token/refresh` (public)

Request: `{ "refreshToken": "..." }`. Response `200`: a new `{ accessToken, refreshToken }` pair.

Each refresh token works **once**. Reusing a spent one is treated as theft: that device's whole session is revoked and the answer is 401.

#### `POST /auth/logout` (public)

Request: `{ "refreshToken": "..." }`. Response `204`. Signs this device out. Unknown tokens get the same 204.

#### `GET /auth/sessions` (signed in)

Response `200`: the signed-in devices.
```json
[{ "sessionId": "...", "deviceId": "Xk3...", "signedInAt": "...", "lastActiveAt": "..." }]
```

#### `DELETE /auth/sessions/:sessionId` (signed in)

Response `204`. Signs one device out. Another user's session id is simply "not found".

#### Every other app endpoint

**Header:** `Authorization: Bearer <accessToken>`.

**Responses:**
- **401:** the token is missing, expired or invalid.
- **403:** the user may not do this (for example, a rider calling a driver endpoint).

The user is reloaded on every request, so a role change or deletion applies at once.

### 1.3 Integration in the mobile app

| Piece | File | What it does |
|---|---|---|
| Sign-in screen | `lib/features/auth/sign_in_screen.dart` | Phone field, then code field. "Change number" goes back. Shown when `session.signedIn` is false (`lib/app.dart`) |
| Session | `lib/core/session.dart` | `requestCode(phone)` calls `/auth/otp/request` and keeps the `integrityNonce`. `verify(phone, code)` gets the Play Integrity token for that nonce, calls `/auth/otp/verify`, saves the tokens and sets `deviceWarning` if `deviceCheck` is `failed` |
| Device id | `Session.deviceId()` | 32 random characters, made once and saved in secure storage |
| Token storage | `lib/core/secure_store.dart` | Android Keystore and iOS Keychain (`first_unlock_this_device`, kept out of iCloud backups). Never SharedPreferences |
| API client | `lib/core/api.dart` | Adds `Authorization: Bearer`. On a 401 it refreshes **once**, with one refresh running at a time even if many calls fail together, then retries. If the refresh is refused it wipes the tokens and `onSignedOut` sends the user to the sign-in screen |
| Play Integrity | `lib/core/device_integrity.dart` | Native call that returns a token for the server's nonce. Debug builds send `dev:<nonce>` |
| Warning banner | `lib/app.dart` | Shown when `deviceWarning` is set; the user can dismiss it |
| Certificate pinning | `lib/core/pinned_client.dart` | Release builds trust only our own CA for the API's domain. HTTPS only |
| Realtime socket | `lib/core/realtime.dart` | Connects to `/realtime` with `auth: { token: <accessToken> }`. When the token expires the server closes the socket; the app refreshes the token and reconnects |
| Push token | `lib/core/push.dart` | After sign-in: `PUT /me/push-token`. Before sign-out: `DELETE /me/push-token` (while still signed in) |
| Sign-out | `Session.signOut()` | Removes the push token, then calls `/auth/logout` and clears the saved tokens |
| Rider / driver mode | `Session.setMode()` | Only the screen changes; the account and tokens stay the same |

**Not in the app yet:** a "Signed-in devices" screen. `GET /auth/sessions` and `DELETE /auth/sessions/:id` are ready for it.

### 1.5 Phone + password (owner decision, 22 Dec 2026)

The app signs in with **phone + password**. A code (our SMS, or Firebase) is needed only to **set** the password: at sign-up ("Create account") and on "Forgot password". Code: `src/auth/password-auth.service.ts`. Tests: `test/password-auth.e2e-spec.ts`.

```mermaid
sequenceDiagram
  participant App
  participant API
  Note over App,API: Sign-up or Forgot password
  App->>API: POST /auth/otp/request {phone, deviceId}
  API-->>App: 202 (SMS sent) + integrityNonce
  App->>API: POST /auth/password/set {phone, code, password, deviceId, integrityToken?}
  API-->>App: accessToken, refreshToken, deviceCheck (every other device signed out)
  Note over App,API: Every later sign-in
  App->>API: POST /auth/start {phone, deviceId}
  API-->>App: integrityNonce
  App->>API: POST /auth/password {phone, password, deviceId, integrityToken?}
  API-->>App: accessToken, refreshToken, deviceCheck
```

| Endpoint | Body | Rules |
|---|---|---|
| `POST /auth/start` | `{ phone, deviceId }` | The Play Integrity nonce for this phone and device. Sends nothing. (Same as `/auth/firebase/start`.) |
| `POST /auth/password/set` | `{ phone, code, password, deviceId, integrityToken? }` or, with Firebase, `{ idToken, password, deviceId, integrityToken? }` | The code works once, on the device that asked for it; a Firebase token once, within 5 minutes. Creates the account on first use. Signs every other device out. Clears a lock. |
| `POST /auth/password` | `{ phone, password, deviceId, integrityToken? }` | 401 `Wrong phone number or password` for a wrong password **and** an unknown number (same answer, same time: a dummy hash is checked). **5 wrong tries lock that number for 15 minutes** (429), whether or not it has an account. A success clears the count. |

- **Password:** 8–128 characters. Stored only as a scrypt hash (`PasswordHasher`), never logged.
- **Device check:** the same as code sign-in: never blocks sign-in; riders are warned, drivers are checked again when going online.
- The code-only sign-in (`/auth/otp/verify`, `/auth/firebase`) still works.

### 1.4 Integration in the dashboard

None. Staff never use the app's tokens on the dashboard, and a bearer token on a staff route is refused (401). Staff sign in with section 2.

---

## 2. Staff sign-in (web dashboard)

Staff are the four roles: `safety` (SOS desk), `ops` (drivers, trips, reports), `finance` (fees) and `admin` (everything).

**Two factors (spec §6):** an SMS code, then a code from an authenticator app (Google Authenticator, Microsoft Authenticator, Aegis).

**The session is a cookie:**
- Name: `__Host-sid`.
- Flags: HttpOnly, Secure, SameSite=Lax.
- Lifetime: it ends after **30 minutes idle**, and after 12 hours at most.

### 2.1 How someone becomes staff

```mermaid
flowchart LR
    A[Very first admin] -->|on the server:<br/>npm run staff -- add 03XX admin| B[Admin with authenticator]
    B -->|Dashboard > Staff:<br/>POST /admin/staff phone + role| C[New staff member<br/>24-hour invite]
    C -->|first sign-in within 24 h<br/>sets up the authenticator| D[Active staff]
    B -->|reset authenticator| C
    B -->|remove| E[Normal user again<br/>signed out everywhere]
```

### 2.2 User flow: signing in

```mermaid
flowchart TD
    A[Dashboard /login: enter phone] --> B[POST /staff/auth/otp/request]
    B --> C[SMS code, only to staff numbers]
    C --> D[Enter SMS code]
    D --> E[POST /staff/auth/sign-in]
    E -- authenticator set up --> F[Pending session cookie, 5 min<br/>opens nothing yet]
    F --> G[Enter code from authenticator app<br/>or a recovery code]
    G --> H[POST /staff/auth/mfa]
    H -- wrong code --> G
    H -- ok --> I[Full session cookie<br/>new id after the 2nd factor]
    E -- invited, not set up yet --> J[Response: ticket + otpauth URI<br/>no cookie]
    J --> K[Page draws QR code<br/>staff scans it with the app]
    K --> L[Enter code the app shows]
    L --> M[POST /staff/auth/enroll]
    M -- ok --> N[Full session cookie<br/>+ 10 recovery codes shown once]
    E -- no invite, no authenticator --> X[403: Ask an admin]
    I --> O[Dashboard: screens for this role]
    N --> O
    O -- 30 min idle, signed out,<br/>role changed or removed --> A
```

### 2.3 Endpoints

All of them except `/me` are public: they work without a session, because they create one.

#### `POST /staff/auth/otp/request`

Request: `{ "phone": "03001234567", "deviceId": "web-<uuid>" }`. Response `202`: `{ "expiresInSeconds": 120 }`.

A code is sent **only** if the number belongs to staff, but the answer is the same either way, so this can't be used to list staff. Limited to 10 per 10 minutes per IP, plus the same per-number and per-device limits as the app.

#### `POST /staff/auth/sign-in`

Request: `{ "phone": "...", "deviceId": "...", "code": "123456" }`. Response `200`, one of:

- Authenticator already set up. Also sets a **pending** session cookie (5 minutes, which opens nothing):
  ```json
  { "next": "mfa" }
  ```
- Invited, but no authenticator yet. No cookie is set:
  ```json
  { "next": "enroll", "ticket": "<43 chars>", "uri": "otpauth://totp/Ride%20Dashboard:%2B92300...?secret=...&issuer=Ride%20Dashboard" }
  ```
  The ticket is single-use, valid for 10 minutes, and stored only as a hash.

Errors:
- `401 Invalid or expired code`: wrong code, or the number is not staff.
- `403 Your authenticator is not set up. Ask an admin.`: no authenticator and no valid invite.
- `403`: posted from another website (login CSRF).

#### `POST /staff/auth/enroll`

Used once, at the first sign-in after an admin added the person.

Request: `{ "ticket": "...", "code": "123456" }` (the code from the newly added authenticator).

Response `200`:
```json
{ "recoveryCodes": ["BMSQ2-27V4Q", "... 10 in total"], "me": { "id": "...", "role": "ops", "name": null } }
```

It also sets the **full** session cookie: the SMS code behind the ticket plus this code are both factors. Recovery codes are shown only now; each works once.

Errors:
- `401 This setup expired. Start again.`: bad or old ticket, or the invite is past 24 hours.
- `401 Wrong code...`: the code from the app is wrong.

#### `POST /staff/auth/mfa`

Request: `{ "code": "123456" }` or `{ "recoveryCode": "BMSQ2-27V4Q" }`. Needs the pending cookie from sign-in.

Response `200`: `{ "id": "...", "role": "safety", "name": "..." }`. It replaces the pending cookie with a full session under a **new id** (a defence against session fixation).

Errors: `401 Wrong code, or the sign-in expired. Start again.`

**Rules:**
- Each authenticator code works once.
- Five wrong codes lock the account's codes for 15 minutes.
- Each sign-in is written to the audit log (`staff.signed_in`, or `staff.signed_in_recovery_code`).

#### `POST /staff/auth/sign-out`

Response `204`. Ends this browser's session and clears the cookie.

#### `GET /staff/auth/me` (any staff session)

Response `200`: `{ "id": "...", "role": "finance", "name": "..." }`. Answers `401` once the session is gone.

#### Every other staff endpoint (`/admin/...`)

**Access:** the full session cookie, and a role allowed on that screen. `admin` is allowed everywhere.

**Responses:**
- **401:** no session, the pending session only, a bearer token, or the session has ended.
- **403:** a role that isn't allowed.

**Security:**
- A POST, PUT or DELETE from another website is treated as having no session (CSRF).
- A user who loses the staff role is signed out on their next request.

#### Admin: managing staff (role `admin`, see `MODULES.md` §17)

| Method | Path | What |
|---|---|---|
| GET | `/admin/staff` | Staff list: phone, name, role, authenticator set up, invite expiry, last sign-in |
| POST | `/admin/staff` | `{ phone, role }`: make someone staff, with a 24-hour invite |
| PUT | `/admin/staff/:id/role` | `{ role }`: signs them out everywhere |
| POST | `/admin/staff/:id/reset-authenticator` | Old authenticator stops working, new invite, signed out |
| DELETE | `/admin/staff/:id` | Back to a normal user, authenticator wiped, signed out |

An admin can't change their own account.

#### Server command: the first admin

```
npm run build
npm run staff -- add +923001234567 admin
```

It prints the authenticator link, asks for a code from the app, then prints 10 recovery codes. `npm run staff -- remove <phone>` demotes the person, wipes the authenticator and ends their sessions.

### 2.4 Integration in the dashboard

| Piece | File | What it does |
|---|---|---|
| API proxy | `src/app/api/[...path]/route.ts` + `src/lib/proxy-paths.ts` | The browser calls `/api/<path>` on the dashboard's own site, and the dashboard server forwards it to `BACKEND_URL`. Only `staff/auth/(otp/request\|sign-in\|enroll\|mfa\|sign-out\|me)`, `admin/*` and `track/*` pass; everything else gets 404. It forwards the cookie, content type, `Origin` and the client IP, and passes back `Set-Cookie`. No CORS is needed |
| Sign-in page | `src/app/login/page.tsx` | Steps: phone → SMS code → authenticator code (or "Lost your phone? Use a recovery code"). For `next: 'enroll'` it draws the QR code in the browser from `uri` (the `qrcode` package), shows the key as text for manual entry, confirms with `/staff/auth/enroll`, then shows the recovery codes once. "Start again" goes back to the phone step |
| Device id | `deviceId()` in the login page | `web-<uuid>`, made once per browser and kept in localStorage. It isn't a secret; it only scopes the SMS limits |
| API helper | `src/lib/api.ts` | `fetch('/api' + path)`. The cookie rides along on its own; no token is ever handled in JavaScript. A 401 on a staff screen sends the user to `/login`. A 403 shows "Your role doesn't have access to this." |
| Staff shell | `src/components/staff.tsx` | Calls `GET /staff/auth/me` on load (sends the user to `/login` if it fails). Shows only the screens for the role. "Sign out" calls `/staff/auth/sign-out` |
| Staff screen | `src/app/(staff)/staff/page.tsx` | Admins add staff (phone and role), change roles, reset authenticators and remove staff |
| Live SOS stream | `src/lib/sos-events.ts` | `EventSource('/api/admin/sos/events')` uses the same cookie. The server ends the stream when the session ends |
| Security headers | `src/proxy.ts`, `next.config.ts` | A per-request nonce CSP, HSTS, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer` |

**Deployment settings:**
- **Backend:** `DASHBOARD_ORIGIN` must be the dashboard's address (only that site may sign staff in), and `MFA_ENCRYPTION_KEY` must be a random secret of 32+ characters. `TRUST_PROXY` must include the dashboard server, so the audit log and rate limits see the real client IP.
- **Dashboard:** `BACKEND_URL` must be the API's private address.

### 2.5 Integration in the mobile app

None. Staff work only on the dashboard. A staff member who also rides or drives signs in to the app with section 1 like anyone else, and that app sign-in never opens staff routes.

---

## 3. Driver registration and approval

A signed-in user becomes a driver by sending an application from **driver mode** in the app. Ops review it on the dashboard.

**Application statuses:**
- `draft`: being filled in.
- `submitted`: waiting for review.
- `approved`: can drive.
- `rejected`: has a reason; the driver can edit and resubmit, which puts it back to `draft`.

### 3.1 User flow

```mermaid
flowchart TD
    A[Signed-in user switches to driver mode] --> B[GET /driver/application]
    B -- no application --> C[Registration screen: details form]
    C --> D[PUT /driver/application]
    D --> E[Upload 7 documents<br/>PUT /driver/application/documents/:type]
    E --> F[POST /driver/application/submit]
    F --> G[Status: submitted<br/>app shows 'under review']
    G --> H[Ops on dashboard:<br/>GET /admin/driver-applications]
    H --> I[Open one: CNIC, documents, fake-GPS count<br/>GET /admin/driver-applications/:id - audit-logged]
    I -- approve --> J[POST .../approve<br/>push: driver.approved]
    I -- reject + reason --> K[POST .../reject<br/>push: driver.rejected]
    J --> L[Driver can go online<br/>PUT /driver/location]
    K --> M[App shows reason]
    M --> C
    L -. later: suspended by ops or SOS rule .-> N[Can't go online until unsuspended]
```

### 3.2 Endpoints: the driver's side (signed in with the app token)

#### `GET /driver/application`

Response `200`:
```json
{
  "application": {
    "status": "draft",
    "vehicleType": "car",
    "fullName": "Bilal Ahmed",
    "gender": "male",
    "cnicMasked": "*********5678",
    "licenseNumber": "LIC-1",
    "vehiclePlate": "LEA-1234",
    "vehicleMake": "Suzuki",
    "vehicleModel": "Alto",
    "vehicleColor": "White",
    "vehicleYear": 2020,
    "rejectionReason": null,
    "submittedAt": null
  },
  "documents": [{ "type": "selfie", "contentType": "image/jpeg", "sizeBytes": 183402, "uploadedAt": "..." }],
  "missingDocuments": ["cnic_front", "cnic_back", "driving_license", "vehicle_registration", "vehicle_photo"]
}
```

`application` is `null` before the first save. The CNIC is never sent back in full, only the last 4 digits.

#### `PUT /driver/application`: details form

```json
{
  "vehicleType": "car",
  "fullName": "Bilal Ahmed",
  "gender": "male",
  "cnic": "35202-1234567-8",
  "licenseNumber": "LIC-1",
  "vehiclePlate": "lea-1234",
  "vehicleMake": "Suzuki",
  "vehicleModel": "Alto",
  "vehicleColor": "White",
  "vehicleYear": 2020,
  "recordingConsent": true
}
```

| Field | Rules |
|---|---|
| `vehicleType` | `bike` (Motorbike), `rickshaw`, `car` (Simple Small Car) or `premium` (Premium AC Car) |
| `fullName` | 3–100 characters |
| `gender` | `male` or `female`. Must match the profile's gender if one is set; otherwise it sets it |
| `cnic` | 13 digits, dashes optional. Stored encrypted; the same CNIC can't register twice |
| `licenseNumber` | 1–30 characters |
| `vehiclePlate` | 2–15 characters `A-Z 0-9 space -`; upper-cased |
| `vehicleMake`, `vehicleModel` | 1–40 characters |
| `vehicleColor` | 1–30 characters |
| `vehicleYear` | 1980 to next year |
| `recordingConsent` | Must be `true` (camera recording during an SOS) |

Response `200`: the application, as in the GET above.

Errors:
- **409:** "This CNIC is already registered"; the gender doesn't match the profile; or the application is under review or approved (only `draft` and `rejected` can be edited).
- **400:** a field is invalid.

#### `PUT /driver/application/documents/:type`: one document

**Request:**
- Multipart, with a single field `file`.
- `:type` is one of: `cnic_front`, `cnic_back`, `selfie`, `driving_license`, `vehicle_registration`, `vehicle_photo`, `police_certificate`. The police certificate is optional; it never appears in `missingDocuments`.
- Uploading the same type again replaces the earlier file.

**Response `200`:** `{ "type": "selfie", "contentType": "image/jpeg", "sizeBytes": 183402, "uploadedAt": "..." }`

**Rules:**
- **Files:** JPEG, PNG or PDF, detected from the file's bytes, not its name or declared type. Up to 5 MB, and 20 uploads a minute.
- **Photo data:** location and device data are stripped from photos.
- **The selfie:** later shown to riders on their trips, so it must be a clear face photo.

**Errors:** `415` (not an image or PDF), `400` (damaged file or unknown type), `409` (under review or approved).

#### `POST /driver/application/submit`

Response `200`: the application with `status: "submitted"`.

Errors: `400 Missing documents: ...`, or `409 No draft application to submit`.

### 3.3 Endpoints: the ops side (dashboard session, role `ops` or `admin`)

| Method | Path | Request | Response |
|---|---|---|---|
| GET | `/admin/driver-applications?status=submitted&page=1` | Status: `draft`, `submitted` (default), `approved` or `rejected`. 50 a page | `[{ userId, fullName, vehicleType, gender, status, submittedAt }]`, oldest first |
| GET | `/admin/driver-applications/:userId` | | Full application with **CNIC in clear**, suspension, `fakeGpsLast30Days { count, lastAt }`, `documents [{ type, contentType, sizeBytes, uploadedAt, url }]`. The `url`s are signed and work for **60 seconds**. **Audit-logged** |
| POST | `/admin/driver-applications/:userId/approve` | | The application (`approved`). The driver gets a push. Audit-logged |
| POST | `/admin/driver-applications/:userId/reject` | `{ "reason": "Licence photo is blurry", "documents": ["driving_license"] }`: reason 5–500 characters, shown to the driver; `documents` optional, each type once. The application shows them as `rejectedDocuments` until resubmitted | The application (`rejected`). The driver gets a push. Audit-logged |

**Errors:** `403` (staff reviewing their own application), `409` (only a `submitted` application can be decided).

**After approval, ops can also suspend or unsuspend a driver** (`MODULES.md` §15):
- `POST /admin/drivers/:id/suspend` with `{ reason }`
- `POST /admin/drivers/:id/unsuspend` with `{ reason }`

### 3.4 Integration in the mobile app

| Piece | File | What it does |
|---|---|---|
| Driver home | `lib/features/driver/driver_home.dart` | In driver mode, loads `GET /driver/application` and shows the matching state:<br/>• none: "Register as a driver to start earning."<br/>• `draft`: "Finish your registration and upload your documents."<br/>• `submitted`: "Your documents are being reviewed."<br/>• `rejected`: the reason, with a button to fix it<br/>• `approved`: go-online controls<br/>It reloads when driver mode opens and after the registration screen closes. The approval or rejection arrives as a push notification on the phone |
| Registration screen | `lib/features/driver/registration_screen.dart` | The details form. It checks the CNIC (13 digits) and the plate before calling the server, to save a round trip. The server re-checks everything. `PUT /driver/application` |
| Document photos | same file | For each of the 7 types: "Take a photo" or "Choose from gallery" (the `image_picker` package, front camera for the selfie, max 1600 px), uploaded with `api.putFile('/driver/application/documents/<type>')`. Ticks show what's done; `missingDocuments` lists the rest |
| Submit | same file | `POST /driver/application/submit`; then back to the driver home, which shows "under review" |
| Going online | `driver_home.dart` | `GET /driver/integrity-nonce`, then the Play Integrity token, then `PUT /driver/location` with `online: true`. Refused while the driver isn't approved, is suspended, has a bill blocking them, or the device check fails |

### 3.5 Integration in the dashboard

| Piece | File | What it does |
|---|---|---|
| Driver approvals list | `src/app/(staff)/drivers/page.tsx` | Tabs: Waiting for review, Approved, Rejected, Draft. 50 a page. Each name links to the review page |
| Review page | `src/app/(staff)/drivers/[userId]/page.tsx` | Details with the CNIC in clear and the fake-GPS count. The 7 documents are shown as images, or a link for PDFs; their 60-second links come with the page, so a reload shows them again. **Approve** asks for confirmation; **Reject** needs a reason (5+ characters). For an approved driver it also has the **Suspend / Unsuspend** panel with a reason |
| Who sees it | `src/components/staff.tsx` | The "Driver approvals" menu item appears for `ops` and `admin` only. The API checks the role again on every call |

---

## 4. Endpoint summary

| # | Method | Path | Who | Front end |
|---|---|---|---|---|
| 1 | POST | `/auth/otp/request` | public | App: sign-in screen |
| 2 | POST | `/auth/otp/verify` | public | App: sign-in screen |
| 2a | POST | `/auth/firebase/start` | public | App: sign-in screen (Firebase) |
| 2b | POST | `/auth/firebase` | public | App: sign-in screen (Firebase) |
| 2c | POST | `/auth/start` | public | App: sign-in screen (integrity nonce) |
| 2d | POST | `/auth/password` | public | App: sign-in screen (phone + password) |
| 2e | POST | `/auth/password/set` | public | App: Set password (sign-up) and New password (forgot) |
| 3 | POST | `/auth/token/refresh` | public | App: API client (automatic on 401) |
| 4 | POST | `/auth/logout` | public | App: sign out |
| 5 | GET | `/auth/sessions` | app user | Not used yet (planned "Signed-in devices" screen) |
| 6 | DELETE | `/auth/sessions/:sessionId` | app user | Not used yet |
| 7 | POST | `/staff/auth/otp/request` | public | Dashboard: /login |
| 8 | POST | `/staff/auth/sign-in` | public | Dashboard: /login |
| 9 | POST | `/staff/auth/enroll` | public (ticket) | Dashboard: /login, first sign-in |
| 10 | POST | `/staff/auth/mfa` | public (pending cookie) | Dashboard: /login |
| 11 | POST | `/staff/auth/sign-out` | public | Dashboard: Sign out button |
| 12 | GET | `/staff/auth/me` | any staff | Dashboard: every page (staff shell) |
| 13 | GET | `/admin/staff` | admin | Dashboard: Staff |
| 14 | POST | `/admin/staff` | admin | Dashboard: Staff (add) |
| 15 | PUT | `/admin/staff/:id/role` | admin | Dashboard: Staff (role dropdown) |
| 16 | POST | `/admin/staff/:id/reset-authenticator` | admin | Dashboard: Staff |
| 17 | DELETE | `/admin/staff/:id` | admin | Dashboard: Staff (remove) |
| 18 | GET | `/driver/application` | app user | App: driver home, registration |
| 19 | PUT | `/driver/application` | app user | App: registration details form |
| 20 | PUT | `/driver/application/documents/:type` | app user | App: registration documents |
| 21 | POST | `/driver/application/submit` | app user | App: registration submit |
| 22 | GET | `/admin/driver-applications` | ops, admin | Dashboard: Driver approvals |
| 23 | GET | `/admin/driver-applications/:userId` | ops, admin | Dashboard: review page |
| 24 | POST | `/admin/driver-applications/:userId/approve` | ops, admin | Dashboard: review page |
| 25 | POST | `/admin/driver-applications/:userId/reject` | ops, admin | Dashboard: review page |
| 26 | POST | `/admin/drivers/:id/suspend` | ops, admin | Dashboard: review page, trip page |
| 27 | POST | `/admin/drivers/:id/unsuspend` | ops, admin | Dashboard: review page, trip page |
| — | — | `npm run staff -- add <phone> admin` | server shell | First admin only |
