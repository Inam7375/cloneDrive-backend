# Commit `71b4208`

**Commit:** `71b4208a806782bcf5738e8bec3915375e4b9d57`  
**Message:** Expand service area to include Peshawar  
**Author:** Abdul Ali  
**Date:** 24 Dec 2026, 18:17 +05:00  
**Branch:** `main` (local)  
**On origin:** not yet — `main` is 1 commit ahead of `origin/main`  
**Files:** 5 (`9` lines added, `7` removed)

This commit widens the ride/map service box so pickups, drop-offs, and place search cover **Peshawar** as well as Islamabad and Rawalpindi.

---

## Files changed and what changed

### `src/rides/geo.ts`

The service-area rectangle used for rides and map lookups was expanded:

| Bound | Before | After |
|---|---|---|
| `minLat` | `33.4` | `33.4` (unchanged) |
| `maxLat` | `33.85` | `34.2` |
| `minLng` | `72.75` | `71.3` |
| `maxLng` | `73.4` | `73.4` (unchanged) |

Comment updated from “Islamabad + Rawalpindi” to “Islamabad, Rawalpindi, and Peshawar”. Points outside this box are still refused.

### `src/rides/rides.schemas.ts`

Ride request validation error text updated:

- Before: `is outside the service area (Islamabad and Rawalpindi)`
- After: `is outside the service area (Islamabad, Rawalpindi, and Peshawar)`

Pickup/drop-off still must sit inside `SERVICE_AREA`.

### `FLUTTER_INTEGRATION.md`

Launch-city decision now says:

- Before: **Islamabad and Rawalpindi**
- After: **Islamabad, Rawalpindi, and Peshawar**

Pickups and drop-offs outside that area are still refused with 400.

### `MODULES.md`

Ride form field `pickup` / `dropoff` docs updated:

- Before: inside the service area (Islamabad and Rawalpindi)
- After: inside the service area (Islamabad, Rawalpindi, and Peshawar)

### `test/navigation.e2e-spec.ts`

- Added test point `PESHAWAR = { lat: 34.0151, lng: 71.5249 }`.
- Photon search bbox expectation updated from `72.75,33.4,73.4,33.85` to `71.3,33.4,73.4,34.2`.
- Reverse geocode for Peshawar now expects **200**.
- Lahore still expects **400** (still outside the box).

---

## Behaviour after this commit

- A ride with pickup or drop-off in Peshawar is accepted if it is inside the new box.
- Address search (`GET /places/search`, `GET /places/reverse`) uses the wider bbox.
- Lahore and other cities outside the box stay blocked.
