# Backend changes for the app (27 Dec 2026)

Two features. All routes need the app's `Authorization: Bearer <accessToken>`. Errors use the usual shape: `{ statusCode, message, error }`.

## 1. Last role (passenger or driver mode)

One account can be both a passenger and a driver, but it works as only one at a time. The backend remembers which side the user was on last, so the app opens there every time, including after signing in on another phone.

### Read it

`GET /me/profile` now has `lastRole`:

```json
{ "phone": "+923001234567", "name": "Sara Khan", "lastRole": "rider", "...": "..." }
```

- `"rider"`: open the passenger side. This is the default for every new account.
- `"driver"`: open the driver side. Drivers who were already approved start on `"driver"`.

**On app start and after sign-in:** call `GET /me/profile` and open the side that `lastRole` names. Don't keep your own copy as the real value. You can cache it for the splash screen, but the backend's value wins.

### Switch it

`PUT /me/profile/role`

```json
{ "role": "driver" }
```

200 → `{ "lastRole": "driver" }`. Then show the other side of the app.

| Status | When | What the app does |
|---|---|---|
| 400 | `role` isn't `rider` or `driver` | bug in the app |
| 409 `Finish your current trip first` | the user has an active trip, as passenger or driver | keep them on the current side |
| 409 `Cancel your ride request first` | switching to driver while a ride request is still searching | ask them to cancel it, then switch |

- **Switching to passenger takes the driver offline.** They stop getting ride requests. The app should stop the location heartbeat. When they switch back, they go online as usual (`PUT /driver/location` with `online: true` and a fresh integrity token).
- Switching to the side the user is already on is fine and returns 200.
- A user who isn't a driver can still switch to driver mode. That side shows driver registration (`/driver/application`). Going online still needs an approved application.

### What the other side refuses

| Call | Refused when | Response |
|---|---|---|
| `PUT /driver/location` with `online: true` (going online) | `lastRole` is `rider` | 409 `Switch to driver mode to go online` |
| `POST /rides` (request a ride) | `lastRole` is `driver` | 409 `Switch to passenger mode to request a ride` |

If you get one of these, call `PUT /me/profile/role`, or move the user to the right side.

## 2. "Rate your ride" pop-up for the passenger

When the driver ends the ride, the passenger gets a pop-up to rate it. Stars and comment are optional: they can rate or skip. The pop-up waits on the backend, so it still shows if the passenger's app was closed or offline when the ride ended.

### How the app learns about it

1. **App open, live:** right after the driver completes the trip, the live connection sends the passenger:
   ```json
   { "event": "trip.rate", "data": { "tripId": "8f0c…" } }
   ```
   Show the pop-up for that trip.
2. **App closed:** the same event arrives as a push notification, titled "How was your ride?". Tapping it opens the app, which then does step 3.
3. **Every app open and every sign-in, passenger side:** call
   `GET /trips/pending-ratings`
   ```json
   {
     "trips": [
       {
         "id": "8f0c…",
         "role": "rider",
         "status": "completed",
         "agreedFare": 500,
         "vehicleType": "car",
         "pickupAddress": "F-7/2, Islamabad",
         "dropoffAddress": "Blue Area, Islamabad",
         "endedAt": "2026-12-27T10:15:00.000Z",
         "canRate": true,
         "myRating": null,
         "driver": { "firstName": "Bilal", "gender": "male", "vehicleType": "car", "vehicle": "White Suzuki Alto (2020)", "plate": "LEA-1234" }
       }
     ]
   }
   ```
   - The items are the same shape as `GET /trips/history`.
   - At most 5 come back, newest first. Show the first, and when the passenger rates or skips it, show the next.
   - An empty list means there's nothing to show.

A trip stays in this list until the passenger **rates** it, **skips** it, or **7 days pass** since the ride ended. Drivers always get an empty list: only passengers get the pop-up.

### Rate

`POST /trips/:id/rating`

```json
{ "stars": 4, "comment": "Clean car" }
```

- `stars` (1–5) is required to submit a rating. `comment` is optional, up to 300 characters.
- 200 → `{ "stars": 4 }`.
- 409 `You already rated this trip`. 404 if the trip isn't the user's, isn't completed, or is more than 7 days old.
- If the passenger types a comment but picks no stars, don't send it. Treat closing the pop-up as **Skip**.

### Skip

`POST /trips/:id/rating/skip` (no body) → **204**.

- The pop-up won't come back for that trip.
- The passenger can still rate it later from trip history while `canRate` is true (within 7 days).
- Calling skip twice is fine (204). 404 if it isn't the user's completed trip.

### Suggested app flow

```mermaid
sequenceDiagram
  participant D as Driver app
  participant API as Backend
  participant P as Passenger app
  D->>API: POST /trips/:id/complete
  API-->>P: trip.rate {tripId} (live, or push if closed)
  Note over P: later, any app open / sign-in
  P->>API: GET /trips/pending-ratings
  API-->>P: trips[ ]
  alt rates
    P->>API: POST /trips/:id/rating {stars, comment?}
  else skips
    P->>API: POST /trips/:id/rating/skip
  end
```

## Summary of new and changed routes

| Route | New or changed |
|---|---|
| `GET /me/profile` | changed: adds `lastRole` |
| `PUT /me/profile/role` | new |
| `PUT /driver/location` | changed: going online needs driver mode |
| `POST /rides` | changed: needs passenger mode |
| `GET /trips/pending-ratings` | new |
| `POST /trips/:id/rating/skip` | new |
| live event / push `trip.rate` | new |
