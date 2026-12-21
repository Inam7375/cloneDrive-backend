# Design gaps: owner decisions and build plan

Decisions from 22 Dec 2026, comparing the Stitch design "Monochrome Ride" with the backend. Already built on `trip-gaps`: cancel reasons, no-show, pressured-cancel report, driver rates rider, cancel %, SOS "I'm safe". Not building: passenger ends ride.

## Decisions

| Topic | Decision |
|---|---|
| Sign-in | **Phone + password.** SMS/Firebase code only at sign-up and on "Forgot password". |
| Vehicle types | **4:** Motorbike, Rickshaw, Simple Small Car, Premium AC Car. |
| Fee plan | **Word plan, pay after:** 8% per ride until a daily cap, then free until 04:00. No advance balance. In-app top-up pays dues. Reminder once dues are 2 days old; blocked on the 5th day. |
| Fee caps | Bike **200**, Rickshaw **300**, Small car **400**, Premium **500** PKR a day. |
| Launch offers | **Later** (first 500 drivers free to Rs 50,000; first 200 riders Rs 250). |
| Payments | **Decide later.** Build top-up + signed webhook with a stand-in provider. |
| Emergency contacts | **5**, and SMS them the tracking link on SOS. |
| Fare range | Rider's offer must be **70%–150%** of the suggested fare for that route and type. |
| Fare picks | Backend returns **4 amounts around the suggested fare**: one step below, suggested, two above (e.g. 220, 240, 260, 280), rounded to 10. |
| New fare rates | Rickshaw 70 + 32/km + 3/min, min 150 · Premium 150 + 60/km + 7/min, min 300. Staff can change them. |
| Auto-match | On = the **first driver who accepts the rider's fare** gets the trip at once. |
| Rider counter | **One counter per driver offer**, between the rider's fare and that driver's ask; the driver accepts or declines. |
| Rider name on requests | **First name only** (plus stars and cancel %). |
| Show location to drivers | Off = drivers see the pickup **rounded to ~500 m** until the rider accepts their offer. |
| Support | **In-app chat with support staff** (dashboard replies), encrypted, rate-limited. |
| Ranking | **Badge tiers.** Behaviour Score = rating average. Bronze to start; Silver 50+ rides, ≥4.5, cancels ≤10%; Gold 200+, ≥4.7, ≤5%; Platinum 500+, ≥4.8, ≤3%. Cap streak = days in a row the cap was reached. Badge only. |

## Assumed (say if wrong)

- **8% of what:** of each **completed** trip's agreed fare, rounded to whole PKR, counted per shift day (04:00–03:59 PKT).
- **"Blocked on the 5th day":** a shift day's dues still unpaid when its 5th day starts → the driver can't go online until paid.
- **Passwords:** at least 8 characters, hashed with scrypt, 5 wrong tries → 15-minute lock per phone. Resetting signs out every other device.
- **Email:** optional, not verified, not used to sign in (as the design's Terms say).
- **Police certificate:** not required (the Terms say so); the design's "Not registered" and "Draft" screens should drop it.
- **Terms:** the version and time accepted are saved at sign-up.

## Build order

1. **Vehicle types + fares:** 4 types, new rates, 70–150% range, 4 fare picks.
2. **Fee system:** 8% capped dues, in-app top-up (stand-in provider), daily reminder, block on day 5. Replaces fee bills.
3. **Sign-in:** password sign-up/sign-in/reset, terms acceptance, optional email.
4. **Matching:** auto-match, one-driver counter, rider first name, location privacy.
5. **Emergency contacts:** 5, still SMSed.
6. **Ranking:** tiers, score, streak.
7. **Support chat.**
8. **Small ones:** per-document rejection flags, recent places.

`context.md` (project root) still has the old fee rules and must be updated to the fee plan above.
