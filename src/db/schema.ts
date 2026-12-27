import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  boolean,
  date,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

// Staff roles (spec 2.6): safety desk (SOS), ops (drivers, trips), finance (fees), admin (everything).
export const STAFF_ROLES = ['safety', 'ops', 'finance', 'admin'] as const;
export const userRole = pgEnum('user_role', ['user', ...STAFF_ROLES]);

export const gender = pgEnum('gender', ['male', 'female']);
// Which side of the app the user used last; the app opens there. One side at a time (going online / requesting checks it).
export const APP_MODES = ['rider', 'driver'] as const;
export const appMode = pgEnum('app_mode', APP_MODES);

export const users = pgTable('users', {
  id: uuid().primaryKey().defaultRandom(),
  phone: text().notNull().unique(),
  role: userRole().notNull().default('user'),
  // Profile (GET/PUT /me/profile). Gender is set once and then locked: it decides who can book women-drivers-only
  // rides, so only support can change it.
  name: text(),
  gender: gender(),
  photoAt: timestamp('photo_at', { withTimezone: true }), // set = a profile photo is stored at users/<id>/photo
  email: text(), // optional, not verified, never used to sign in
  passwordHash: text('password_hash'), // scrypt (PasswordHasher); null until set at sign-up or reset
  termsVersion: text('terms_version'), // the Terms and Conditions version last accepted
  termsAcceptedAt: timestamp('terms_accepted_at', { withTimezone: true }),
  // "Show your location to drivers": off = drivers browsing requests see the pickup only to ~500 m until matched.
  showLocationToDrivers: boolean('show_location_to_drivers').notNull().default(true),
  lastRole: appMode('last_role').notNull().default('rider'),
  createdAt: createdAt(),
});

// Wrong passwords per phone number, for accounts that exist or not (so a lock doesn't reveal which numbers have one).
export const signInFailures = pgTable('sign_in_failures', {
  phone: text().primaryKey(),
  fails: integer().notNull().default(0),
  lockedUntil: timestamp('locked_until', { withTimezone: true }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// car = "Simple Small Car", premium = "Premium AC Car", bike = "Motorbike".
export const VEHICLE_TYPES = ['bike', 'rickshaw', 'car', 'premium'] as const;
export type VehicleType = (typeof VEHICLE_TYPES)[number];
// on_hold: staff paused the review (e.g. calling the driver); the driver still sees "submitted".
export const APPLICATION_STATUSES = ['draft', 'submitted', 'approved', 'rejected', 'on_hold'] as const;
export const DOCUMENT_TYPES = [
  'cnic_front',
  'cnic_back',
  'selfie',
  'driving_license',
  'vehicle_registration',
  'vehicle_photo',
  'police_certificate',
] as const;

export const vehicleType = pgEnum('vehicle_type', VEHICLE_TYPES);
export const applicationStatus = pgEnum('driver_application_status', APPLICATION_STATUSES);
export const documentType = pgEnum('driver_document_type', DOCUMENT_TYPES);

export const driverApplications = pgTable(
  'driver_applications',
  {
    userId: uuid('user_id').primaryKey().references(() => users.id),
    status: applicationStatus().notNull().default('draft'),
    vehicleType: vehicleType('vehicle_type').notNull(),
    fullName: text('full_name').notNull(),
    gender: gender().notNull(),
    cnicEncrypted: text('cnic_encrypted').notNull(),
    cnicHash: text('cnic_hash').notNull().unique(), // one CNIC, one driver
    licenseNumber: text('license_number').notNull(),
    vehiclePlate: text('vehicle_plate').notNull(),
    vehicleMake: text('vehicle_make').notNull(),
    vehicleModel: text('vehicle_model').notNull(),
    vehicleColor: text('vehicle_color').notNull(),
    vehicleYear: integer('vehicle_year').notNull(),
    recordingConsentAt: timestamp('recording_consent_at', { withTimezone: true }).notNull(),
    // Set while suspended pending review (an SOS stream stopped, or an SOS outcome); a suspended driver can't go online.
    // The approved vehicle the driver drives now; its details are copied into the vehicle columns above.
    activeVehicleId: uuid('active_vehicle_id'),
    // Going online locks the vehicle until the shift day ends (04:00): one vehicle type, one fee cap per day.
    vehicleLockedUntil: timestamp('vehicle_locked_until', { withTimezone: true }),
    suspendedAt: timestamp('suspended_at', { withTimezone: true }),
    suspendedReason: text('suspended_reason'),
    rejectionReason: text('rejection_reason'),
    holdNote: text('hold_note'), // staff only, never shown to the driver
    heldBy: uuid('held_by').references(() => users.id),
    heldAt: timestamp('held_at', { withTimezone: true }),
    rejectedDocuments: documentType('rejected_documents').array(), // which documents to re-upload; cleared on resubmit
    reviewedBy: uuid('reviewed_by').references(() => users.id),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
    submittedAt: timestamp('submitted_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('driver_applications_status_idx').on(t.status, t.submittedAt)],
);

/** A driver's vehicles, up to MAX_VEHICLES. The first comes from the approved application; extra ones are reviewed alone. */
export const VEHICLE_STATUSES = ['draft', 'pending', 'approved', 'rejected'] as const;
export const vehicleStatus = pgEnum('vehicle_status', VEHICLE_STATUSES);
export const VEHICLE_DOCUMENT_TYPES = ['vehicle_registration', 'vehicle_photo'] as const;

export const vehicles = pgTable(
  'vehicles',
  {
    id: uuid().primaryKey().defaultRandom(),
    driverId: uuid('driver_id').notNull().references(() => users.id),
    status: vehicleStatus().notNull().default('draft'),
    vehicleType: vehicleType('vehicle_type').notNull(),
    plate: text().notNull(),
    make: text().notNull(),
    model: text().notNull(),
    color: text().notNull(),
    year: integer().notNull(),
    rejectionReason: text('rejection_reason'),
    rejectedDocuments: documentType('rejected_documents').array(),
    reviewedBy: uuid('reviewed_by').references(() => users.id),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
    submittedAt: timestamp('submitted_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('vehicles_driver_plate').on(t.driverId, t.plate), index('vehicles_status_idx').on(t.status, t.submittedAt)],
);

export const vehicleDocuments = pgTable(
  'vehicle_documents',
  {
    vehicleId: uuid('vehicle_id').notNull().references(() => vehicles.id),
    type: documentType().notNull(),
    storageKey: text('storage_key').notNull(),
    contentType: text('content_type').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    uploadedAt: timestamp('uploaded_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.vehicleId, t.type] })],
);

export const driverDocuments = pgTable(
  'driver_documents',
  {
    userId: uuid('user_id').notNull().references(() => users.id),
    type: documentType().notNull(),
    storageKey: text('storage_key').notNull(),
    contentType: text('content_type').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    uploadedAt: timestamp('uploaded_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.type] })],
);

// One row per code sent. The code itself is never stored, only its keyed hash.
export const otpChallenges = pgTable(
  'otp_challenges',
  {
    id: uuid().primaryKey().defaultRandom(),
    phone: text().notNull(),
    deviceId: text('device_id').notNull(),
    codeHash: text('code_hash').notNull(),
    attempts: integer().notNull().default(0),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    ip: text(),
    createdAt: createdAt(),
  },
  (t) => [index('otp_challenges_phone_idx').on(t.phone, t.createdAt), index('otp_challenges_device_idx').on(t.deviceId, t.createdAt)],
);

// Firebase ID tokens already exchanged for our tokens (HMAC of the token): each works once, so a copied one can't be
// replayed. Rows only matter during the 5-minute freshness window and are deleted after an hour.
export const firebaseSignIns = pgTable('firebase_sign_ins', {
  tokenHash: text('token_hash').primaryKey(),
  createdAt: createdAt(),
});

// Refresh tokens for @nestjs/authentication's TokenService. A family = one signed-in device (a session).
// user_id has no foreign key: the library's store contract tests use ids that are not real users.
export const refreshTokens = pgTable(
  'refresh_tokens',
  {
    id: text().primaryKey(), // SHA-256 of the token, never the token
    familyId: text('family_id').notNull(),
    userId: text('user_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    familyExpiresAt: timestamp('family_expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    claims: jsonb().$type<Record<string, unknown>>(),
  },
  (t) => [index('refresh_tokens_family_idx').on(t.familyId), index('refresh_tokens_user_idx').on(t.userId)],
);

// Dashboard staff sign in with a browser session (HttpOnly cookie) plus an authenticator-app code.
export const staffSessions = pgTable(
  'staff_sessions',
  {
    id: text().primaryKey(), // SHA-256 of the cookie token, never the token
    userId: text('user_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    lastActiveAt: timestamp('last_active_at', { withTimezone: true }).notNull(),
    mfa: text().$type<'pending' | 'verified'>(),
    metadata: jsonb().$type<Record<string, unknown>>(),
  },
  (t) => [index('staff_sessions_user_idx').on(t.userId)],
);

export const mfaTotp = pgTable('mfa_totp', {
  userId: text('user_id').primaryKey(),
  secret: text().notNull(), // sealed by the library (AES-256-GCM, bound to the user id)
  confirmed: boolean().notNull(),
  pendingSecret: text('pending_secret'),
  lastUsedStep: bigint('last_used_step', { mode: 'number' }),
});

// An admin added this person as staff: for 24 h their first sign-in may set up an authenticator. After the SMS code,
// a 10-minute single-use ticket (stored hashed) links that sign-in to the authenticator code that confirms it.
export const staffInvites = pgTable('staff_invites', {
  userId: uuid('user_id').primaryKey().references(() => users.id),
  createdBy: uuid('created_by').notNull().references(() => users.id),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  ticketHash: text('ticket_hash').unique(),
  ticketExpiresAt: timestamp('ticket_expires_at', { withTimezone: true }),
});

export const mfaRecoveryCodes = pgTable(
  'mfa_recovery_codes',
  { userId: text('user_id').notNull(), hash: text().notNull() },
  (t) => [primaryKey({ columns: [t.userId, t.hash] })],
);

export const mfaFailures = pgTable(
  'mfa_failures',
  {
    id: bigserial({ mode: 'number' }).primaryKey(),
    userId: text('user_id').notNull(),
    at: timestamp({ withTimezone: true }).notNull(),
  },
  (t) => [index('mfa_failures_user_idx').on(t.userId, t.at)],
);

export const revokedRefreshFamilies = pgTable('revoked_refresh_families', {
  familyId: text('family_id').primaryKey(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }).notNull().defaultNow(),
});

// ---- Rides ----

// shortcut: locations in Postgres with a distance query; fine for ~1,000 drivers, move to Redis GEO past that.
export const driverLocations = pgTable(
  'driver_locations',
  {
    driverId: uuid('driver_id').primaryKey().references(() => users.id),
    lat: doublePrecision().notNull(),
    lng: doublePrecision().notNull(),
    online: boolean().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('driver_locations_online_idx').on(t.online, t.lat, t.lng)],
);

// Fake GPS seen while a driver tried to be online (spec §6: block the driver and flag the account). At most one row a
// minute per driver; staff see the count when reviewing the driver.
export const fakeGpsFlags = pgTable(
  'fake_gps_flags',
  {
    id: bigserial({ mode: 'number' }).primaryKey(),
    driverId: uuid('driver_id').notNull().references(() => users.id),
    lat: doublePrecision().notNull(), // the faked position, kept as evidence
    lng: doublePrecision().notNull(),
    at: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('fake_gps_flags_driver_idx').on(t.driverId, t.at)],
);

export const RIDE_REQUEST_STATUSES = ['open', 'accepted', 'cancelled', 'expired'] as const;
// Why a request or trip was cancelled. no_show: the driver waited at pickup; it counts as the rider's cancellation.
export const CANCEL_REASONS = [
  'plans_changed',
  'fare_wrong',
  'wrong_pickup',
  'long_wait',
  'vehicle_problem',
  'cant_do_ride',
  'no_show',
  'other',
] as const;
export const cancelReason = pgEnum('cancel_reason', CANCEL_REASONS);
export const rideRequestStatus = pgEnum('ride_request_status', RIDE_REQUEST_STATUSES);

export const rideRequests = pgTable(
  'ride_requests',
  {
    id: uuid().primaryKey().defaultRandom(),
    riderId: uuid('rider_id').notNull().references(() => users.id),
    vehicleType: vehicleType('vehicle_type').notNull(),
    womenOnly: boolean('women_only').notNull().default(false),
    autoMatch: boolean('auto_match').notNull().default(false), // the first driver to accept the rider's fare gets the ride
    exactPickup: boolean('exact_pickup').notNull().default(true), // the rider's location setting when they asked
    pickupLat: doublePrecision('pickup_lat').notNull(),
    pickupLng: doublePrecision('pickup_lng').notNull(),
    pickupAddress: text('pickup_address').notNull(),
    dropoffLat: doublePrecision('dropoff_lat').notNull(),
    dropoffLng: doublePrecision('dropoff_lng').notNull(),
    dropoffAddress: text('dropoff_address').notNull(),
    offeredFare: integer('offered_fare').notNull(), // whole PKR
    suggestedFare: integer('suggested_fare'), // ours for this route when requested; every fare must stay 70%-150% of it
    status: rideRequestStatus().notNull().default('open'),
    cancelReason: cancelReason('cancel_reason'),
    cancelNote: text('cancel_note'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index('ride_requests_open_idx').on(t.status, t.vehicleType, t.pickupLat, t.pickupLng),
    uniqueIndex('ride_requests_one_open_per_rider').on(t.riderId).where(sql`status = 'open'`),
  ],
);

export const offerStatus = pgEnum('ride_offer_status', ['pending', 'accepted', 'rejected']);

export const rideOffers = pgTable(
  'ride_offers',
  {
    id: uuid().primaryKey().defaultRandom(),
    rideRequestId: uuid('ride_request_id').notNull().references(() => rideRequests.id),
    driverId: uuid('driver_id').notNull().references(() => users.id),
    amount: integer().notNull(), // whole PKR
    status: offerStatus().notNull().default('pending'),
    // The rider's one counter to this driver's ask, between the rider's fare and the ask.
    counterAmount: integer('counter_amount'),
    counterStatus: text('counter_status'), // pending | declined
    createdAt: createdAt(),
  },
  (t) => [unique('ride_offers_one_per_driver').on(t.rideRequestId, t.driverId)],
);

/** "Ignore" on a ride request: that driver stops seeing it; the request stays open for the others. */
export const rideRequestIgnores = pgTable(
  'ride_request_ignores',
  {
    rideRequestId: uuid('ride_request_id').notNull().references(() => rideRequests.id),
    driverId: uuid('driver_id').notNull().references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.rideRequestId, t.driverId] })],
);

export const TRIP_STATUSES = ['driver_assigned', 'driver_arrived', 'in_progress', 'completed', 'cancelled'] as const;
export const tripStatus = pgEnum('trip_status', TRIP_STATUSES);
const ACTIVE_TRIP = sql`status IN ('driver_assigned', 'driver_arrived', 'in_progress')`;

export const trips = pgTable(
  'trips',
  {
    id: uuid().primaryKey().defaultRandom(),
    rideRequestId: uuid('ride_request_id').notNull().unique().references(() => rideRequests.id),
    riderId: uuid('rider_id').notNull().references(() => users.id),
    driverId: uuid('driver_id').notNull().references(() => users.id),
    agreedFare: integer('agreed_fare').notNull(), // whole PKR, paid in cash
    status: tripStatus().notNull().default('driver_assigned'),
    cancelledBy: uuid('cancelled_by').references(() => users.id),
    cancelReason: cancelReason('cancel_reason'),
    cancelNote: text('cancel_note'),
    riderConfirmedEnd: boolean('rider_confirmed_end').notNull().default(false),
    // The rider closed the "Rate your ride" pop-up without rating; it stops showing (rating stays open 7 days).
    riderRatingSkippedAt: timestamp('rider_rating_skipped_at', { withTimezone: true }),
    arrivedAt: timestamp('arrived_at', { withTimezone: true }),
    startedAt: timestamp('started_at', { withTimezone: true }),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    // The database guarantees one active trip per driver and per rider, even under concurrent accepts.
    uniqueIndex('trips_one_active_per_driver').on(t.driverId).where(ACTIVE_TRIP),
    uniqueIndex('trips_one_active_per_rider').on(t.riderId).where(ACTIVE_TRIP),
    index('trips_driver_ended_idx').on(t.driverId, t.endedAt), // daily earnings for the fee engine
    index('trips_rider_history_idx').on(t.riderId, t.createdAt), // GET /trips/history
    index('trips_driver_history_idx').on(t.driverId, t.createdAt),
  ],
);

// ---- Daily driver fee ----

// Rates change here, not in code. The row with the latest effective_from on or before the shift date applies.
// Owner rule (22 Dec 2026): 8% of each completed ride until the daily cap.
export const feeConfig = pgTable(
  'fee_config',
  {
    id: bigserial({ mode: 'number' }).primaryKey(),
    vehicleType: vehicleType('vehicle_type').notNull(),
    percent: integer().notNull(),
    dailyCap: integer('daily_cap').notNull(), // whole PKR
    effectiveFrom: date('effective_from', { mode: 'string' }).notNull(),
  },
  (t) => [unique('fee_config_vehicle_date').on(t.vehicleType, t.effectiveFrom)],
);

export const feeBillStatus = pgEnum('fee_bill_status', ['unpaid', 'paid', 'waived']);

export const feeBills = pgTable(
  'fee_bills',
  {
    id: uuid().primaryKey().defaultRandom(),
    driverId: uuid('driver_id').notNull().references(() => users.id),
    shiftDate: date('shift_date', { mode: 'string' }).notNull(), // the shift starting 04:00 PKT on this date
    vehicleType: vehicleType('vehicle_type').notNull(),
    earnings: integer().notNull(),
    fee: integer().notNull(),
    capped: boolean().notNull().default(false), // the day's fee reached the cap (counts toward the cap streak)
    billRef: text('bill_ref').notNull().unique(), // our payment reference for this day (FEE...)
    status: feeBillStatus().notNull().default('unpaid'),
    paidAt: timestamp('paid_at', { withTimezone: true }),
    waivedBy: uuid('waived_by').references(() => users.id),
    waivedReason: text('waived_reason'),
    // Finance can push the block date out (spec 2.3); unset = the start of the 5th day.
    dueExtendedTo: timestamp('due_extended_to', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [unique('fee_bills_one_per_shift').on(t.driverId, t.shiftDate), index('fee_bills_status_idx').on(t.status, t.driverId)],
);

// An in-app top-up: one checkout that pays every day unpaid when it was started. A newer top-up cancels older pending ones,
// so the same days can't be paid twice.
export const feeTopups = pgTable(
  'fee_topups',
  {
    id: uuid().primaryKey().defaultRandom(),
    driverId: uuid('driver_id').notNull().references(() => users.id),
    ref: text().notNull().unique(), // TOP...
    amount: integer().notNull(),
    billIds: uuid('bill_ids').array().notNull(),
    status: text().notNull().default('pending'), // pending | paid | cancelled
    createdAt: createdAt(),
    paidAt: timestamp('paid_at', { withTimezone: true }),
  },
  (t) => [index('fee_topups_driver_idx').on(t.driverId, t.status)],
);

// Every signed payment notification, kept as received. Unsigned ones are refused and not stored.
export const paymentEvents = pgTable('payment_events', {
  id: bigserial({ mode: 'number' }).primaryKey(),
  provider: text().notNull(),
  providerTxnId: text('provider_txn_id').notNull().unique(), // a repeated notification is recognised, not re-applied
  billRef: text('bill_ref').notNull(), // a top-up's ref (TOP...) or a day's (FEE...)
  amount: integer().notNull(),
  outcome: text().notNull(), // paid | unknown_bill | amount_mismatch | not_unpaid
  payload: jsonb().notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
});

// One unpaid-fee alert per driver per day.
export const feeAlerts = pgTable(
  'fee_alerts',
  {
    driverId: uuid('driver_id').notNull().references(() => users.id),
    alertDate: date('alert_date', { mode: 'string' }).notNull(),
    unpaidTotal: integer('unpaid_total').notNull(),
    sentAt: timestamp('sent_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.driverId, t.alertDate] })],
);

// ---- Navigation ----

// Suggested-fare rates per vehicle; the row with the latest effective_from on or before today applies. Whole PKR.
export const fareConfig = pgTable(
  'fare_config',
  {
    id: bigserial({ mode: 'number' }).primaryKey(),
    vehicleType: vehicleType('vehicle_type').notNull(),
    base: integer().notNull(),
    perKm: integer('per_km').notNull(),
    perMin: integer('per_min').notNull(),
    minimum: integer().notNull(),
    effectiveFrom: date('effective_from', { mode: 'string' }).notNull(),
  },
  (t) => [unique('fare_config_vehicle_date').on(t.vehicleType, t.effectiveFrom)],
);

// Local names OpenStreetMap doesn't know ("Faisal Masjid gate 3", "Saddar bus stop"), shown before Photon results.
export const landmarks = pgTable(
  'landmarks',
  {
    id: uuid().primaryKey().defaultRandom(),
    name: text().notNull(),
    lat: doublePrecision().notNull(),
    lng: doublePrecision().notNull(),
    createdBy: uuid('created_by').notNull().references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [index('landmarks_name_idx').on(sql`lower(${t.name})`)],
);

// ---- Emergency (SOS) ----

export const trustedContacts = pgTable(
  'trusted_contacts',
  {
    userId: uuid('user_id').notNull().references(() => users.id),
    phone: text().notNull(),
    name: text().notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.phone] })],
);

export const SOS_STATUSES = ['open', 'accepted', 'closed'] as const;
export const SOS_OUTCOMES = ['false_alarm', 'warning', 'ban', 'police_case'] as const;
export const sosStatus = pgEnum('sos_status', SOS_STATUSES);
export const sosOutcome = pgEnum('sos_outcome', SOS_OUTCOMES);

export const sosIncidents = pgTable(
  'sos_incidents',
  {
    id: uuid().primaryKey().defaultRandom(),
    tripId: uuid('trip_id').notNull().references(() => trips.id),
    riderId: uuid('rider_id').notNull().references(() => users.id),
    driverId: uuid('driver_id').notNull().references(() => users.id),
    triggeredBy: uuid('triggered_by').notNull().references(() => users.id),
    status: sosStatus().notNull().default('open'),
    agentId: uuid('agent_id').references(() => users.id),
    outcome: sosOutcome(),
    notes: text(),
    trackTokenHash: text('track_token_hash').notNull().unique(), // SHA-256 of the tracking-link token, never the token
    driverStreamSeenAt: timestamp('driver_stream_seen_at', { withTimezone: true }), // last time LiveKit showed the driver's video
    driverSuspendedAt: timestamp('driver_suspended_at', { withTimezone: true }), // auto-suspended because the stream stopped
    openedAt: timestamp('opened_at', { withTimezone: true }).notNull().defaultNow(),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }),
    safeAt: timestamp('safe_at', { withTimezone: true }), // the person who pressed SOS said "I'm safe"; staff still close it
    closedAt: timestamp('closed_at', { withTimezone: true }),
  },
  (t) => [
    // Pressing SOS again on the same trip returns the incident already running.
    uniqueIndex('sos_one_live_per_trip').on(t.tripId).where(sql`status <> 'closed'`),
    index('sos_status_idx').on(t.status, t.openedAt),
  ],
);

export const sosLocations = pgTable(
  'sos_locations',
  {
    id: bigserial({ mode: 'number' }).primaryKey(),
    incidentId: uuid('incident_id').notNull().references(() => sosIncidents.id),
    userId: uuid('user_id').notNull().references(() => users.id),
    lat: doublePrecision().notNull(),
    lng: doublePrecision().notNull(),
    at: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('sos_locations_incident_idx').on(t.incidentId, t.at)],
);

export const recordings = pgTable(
  'recordings',
  {
    id: uuid().primaryKey().defaultRandom(),
    incidentId: uuid('incident_id').notNull().references(() => sosIncidents.id),
    userId: uuid('user_id').notNull().references(() => users.id), // whose phone recorded it
    r2Key: text('r2_key').notNull().unique(),
    contentType: text('content_type').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    legalHold: boolean('legal_hold').notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [index('recordings_expiry_idx').on(t.legalHold, t.expiresAt)],
);

// Append-only: a trigger in the migrations refuses UPDATE, DELETE and TRUNCATE.
export const auditLog = pgTable('audit_log', {
  id: bigserial({ mode: 'number' }).primaryKey(),
  actorId: uuid('actor_id').notNull().references(() => users.id),
  action: text().notNull(),
  target: text().notNull(),
  details: text(), // the reason staff gave, when the action needs one
  ip: text(),
  createdAt: createdAt(),
});

// ---- Push notifications ----

// FCM registration tokens. A token belongs to one app install, so it moves to whoever signs in on that phone.
export const pushTokens = pgTable(
  'push_tokens',
  {
    token: text().primaryKey(),
    userId: uuid('user_id').notNull().references(() => users.id),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('push_tokens_user_idx').on(t.userId, t.updatedAt)],
);

// ---- Ratings and reports ----

// The rider rates the driver once per completed trip (spec 2.1). Drivers' averages show on offers and trips.
export const tripRatings = pgTable(
  'trip_ratings',
  {
    tripId: uuid('trip_id').primaryKey().references(() => trips.id), // one rating per trip
    driverId: uuid('driver_id').notNull().references(() => users.id),
    riderId: uuid('rider_id').notNull().references(() => users.id),
    stars: integer().notNull(),
    comment: text(),
    createdAt: createdAt(),
  },
  (t) => [index('trip_ratings_driver_idx').on(t.driverId)],
);

// The driver rates the rider once per completed trip. Riders' averages show to drivers on requests and trips.
export const riderRatings = pgTable(
  'rider_ratings',
  {
    tripId: uuid('trip_id').primaryKey().references(() => trips.id), // one rating per trip
    riderId: uuid('rider_id').notNull().references(() => users.id),
    driverId: uuid('driver_id').notNull().references(() => users.id),
    stars: integer().notNull(),
    comment: text(),
    createdAt: createdAt(),
  },
  (t) => [index('rider_ratings_rider_idx').on(t.riderId)],
);

export const REPORT_CATEGORIES = [
  'unsafe_driving',
  'harassment',
  'rude_behaviour',
  'asked_more_money',
  'wrong_vehicle_or_driver',
  'pressured_to_cancel', // the other side pushed this person to cancel (so the cancellation counts against them)
  'other',
] as const;
export const reportCategory = pgEnum('report_category', REPORT_CATEGORIES);
export const reportStatus = pgEnum('report_status', ['open', 'closed']);

// "Report a problem" on a trip, by its rider or driver. Ops handle them (dashboard, spec 2.6).
export const tripReports = pgTable(
  'trip_reports',
  {
    id: uuid().primaryKey().defaultRandom(),
    tripId: uuid('trip_id').notNull().references(() => trips.id),
    reporterId: uuid('reporter_id').notNull().references(() => users.id),
    category: reportCategory().notNull(),
    details: text().notNull(),
    status: reportStatus().notNull().default('open'),
    resolution: text(), // what ops found and did, when closing it
    closedBy: uuid('closed_by').references(() => users.id),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [unique('trip_reports_one_per_reporter').on(t.tripId, t.reporterId), index('trip_reports_status_idx').on(t.status, t.createdAt)],
);

// ---- Saved places ----

export const placeKind = pgEnum('place_kind', ['home', 'work', 'other']);

// Home / work / favourites for quick booking. Where someone lives is exactly what a stalker wants, so name, address
// and coordinates are one AES-GCM sealed JSON (FieldCipher); only the kind is in clear (one home, one work).
export const savedPlaces = pgTable(
  'saved_places',
  {
    id: uuid().primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull().references(() => users.id),
    kind: placeKind().notNull(),
    sealed: text().notNull(),
    position: integer().notNull(), // order in the user's list
  },
  (t) => [
    index('saved_places_user_idx').on(t.userId, t.position),
    uniqueIndex('saved_places_one_home_work').on(t.userId, t.kind).where(sql`kind <> 'other'`),
  ],
);

// ---- In-app chat ----

// Rider-driver messages on a trip (spec 2.1: phone numbers are never shown). The text is sealed with FieldCipher;
// staff can still read it for a report or an SOS.
export const tripMessages = pgTable(
  'trip_messages',
  {
    id: bigserial({ mode: 'number' }).primaryKey(),
    tripId: uuid('trip_id').notNull().references(() => trips.id),
    senderId: uuid('sender_id').notNull().references(() => users.id),
    sealed: text().notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('trip_messages_trip_idx').on(t.tripId, t.id)],
);

// ---- Support chat ----

// One thread per app user with the support team. Encrypted like trip chat (FieldCipher).
export const supportMessages = pgTable(
  'support_messages',
  {
    id: bigserial({ mode: 'number' }).primaryKey(),
    userId: uuid('user_id').notNull().references(() => users.id), // whose thread
    staffId: uuid('staff_id').references(() => users.id), // null = written by the user
    sealed: text().notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('support_messages_user_idx').on(t.userId, t.id)],
);

// ---- Share trip ----

// Live tracking links a rider or driver sends to family during a trip (spec 2.1). Only the token's hash is kept;
// the link stops working when the trip ends.
export const tripShares = pgTable(
  'trip_shares',
  {
    tokenHash: text('token_hash').primaryKey(),
    tripId: uuid('trip_id').notNull().references(() => trips.id),
    createdBy: uuid('created_by').notNull().references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [index('trip_shares_trip_idx').on(t.tripId, t.createdBy)],
);
