-- Architecture-state-fitness deterministic fixture generator (Task 02).
--
-- Produces exactly:
--   10,000 users              (ids 1..10000)
--   1,000 lobbies             (ids 1..1000)
--   10,000 lobby_members      (10 distinct members per lobby, owner included)
--   10,000 billing_accounts   (one PERSONAL/ACTIVE account per fixture user)
--   10,000 user_roles         (ROLE_USER for every fixture user)
--   1,000 billing_subscriptions (one ACTIVE PRO subscription per lobby owner --
--                               see "Entitlements" below)
--   500,000 events            (50 per user)
--
-- Run only against a freshly migrated, EMPTY dedicated database. This script
-- refuses to run if the users table already has rows, so re-running it never
-- silently appends duplicate data; run sql/40-reset.sql first.
--
-- See README.md "Generation algorithm" for the full rationale. Summary:
--   * Membership is a deterministic partition: users (n-1)*10+1 .. n*10 are the
--     10 distinct members of lobby n, and the lobby owner is always the first
--     (lowest-id) member of its block.
--   * Entitlements: EntitlementService.FREE caps a lobby at 4 members, but every
--     fixture lobby has 10. Every lobby owner therefore gets a deterministic,
--     synthetic, ACTIVE PRO billing_subscription (PRO allows up to 20 members per
--     lobby, up to 10 lobbies), so EffectivePlanResolver/EntitlementService see a
--     self-consistent, legitimate state for the dataset's own 10-member lobbies --
--     see "Entitlements" below.
--   * Each user's event durations are short (15-45 and 10-30 minutes), so each
--     user is individually busy only ~12% of the week -- this keeps the UNION
--     of all 10 lobby members' busy time well short of saturating the week,
--     leaving substantial, meaningful free time at the lobby level.
--   * Each user's 50 events are 25 "pairs", spread deterministically across the
--     whole fixed 7-day window (one 24,192s slot per pair index; see "Temporal
--     distribution" below) rather than clustered near one offset. Pair p's class
--     (p % 3) decides the relationship between its two events:
--       class 0 (p % 3 = 0): the second event overlaps the first (5-20 min
--         before the first event's end), guaranteeing a conflict.
--       class 1 (p % 3 = 1): a short 5-60 minute non-overlapping gap.
--       class 2 (p % 3 = 2): a wide 2-5 hour non-overlapping gap -- a
--         meaningful free interval.
--   * Every 5th event (index % 5 = 0) is PRIVATE; the rest are SHARED.
--   * All timestamps fall inside the fixed window
--     [2026-01-01T00:00:00Z, 2026-01-08T00:00:00Z).
--   * Every INSERT ... SELECT that feeds an identity/serial column carries an
--     explicit ORDER BY, so every generated id (billing_accounts.id,
--     lobby_members' implicit order, events.id, billing_subscriptions.id, ...)
--     is assigned in a fixed, documented row order rather than depending on
--     whatever order an unordered SELECT happens to produce -- this is what
--     makes sql/30-checksum.sql's id-inclusive checksum reproducible run to run.

\set ON_ERROR_STOP on

-- Absolute path: this generator is only ever run via scripts/db.mjs, which copies this
-- directory's sql/ files into the container at this fixed path (relative \i resolution depends
-- on how psql is invoked, so an absolute path is used instead for robustness).
\i /fixture-sql/00-functions.sql

DO $guard$
BEGIN
  IF EXISTS (SELECT 1 FROM users LIMIT 1) THEN
    RAISE EXCEPTION
      'Fixture dataset already present (users table is not empty). '
      'Run scripts/reset.mjs before regenerating -- this generator never appends.';
  END IF;
END
$guard$;

-- ---------------------------------------------------------------------------
-- Users (10,000) + roles + personal billing accounts
-- ---------------------------------------------------------------------------
INSERT INTO users (username, email, password, created_at, version)
SELECT
  'fixture_user_' || lpad(u::text, 5, '0'),
  'fixture_user_' || lpad(u::text, 5, '0') || '@fixture.lined.test',
  'FIXTURE-SYNTHETIC-NOT-A-REAL-CREDENTIAL',
  TIMESTAMPTZ '2026-01-01T00:00:00Z',
  0
FROM generate_series(1, 10000) AS g(u)
ORDER BY u;

INSERT INTO user_roles (user_id, role_id)
SELECT u.id, r.id
FROM users u
JOIN roles r ON r.name = 'ROLE_USER'
WHERE u.id BETWEEN 1 AND 10000
ORDER BY u.id;

INSERT INTO billing_accounts (owner_user_id, type, status, version, created_at, updated_at)
SELECT id, 'PERSONAL', 'ACTIVE', 0,
       TIMESTAMPTZ '2026-01-01T00:00:00Z', TIMESTAMPTZ '2026-01-01T00:00:00Z'
FROM users
WHERE id BETWEEN 1 AND 10000
ORDER BY id;

-- ---------------------------------------------------------------------------
-- Lobbies (1,000) -- owner is the lowest-id user of its 10-user block
-- ---------------------------------------------------------------------------
INSERT INTO lobbies (name, lobby_type, owner_id, version, lifecycle_status,
                      access_mode, restriction_reason)
SELECT
  'Fixture Lobby ' || lpad(l::text, 4, '0'),
  (ARRAY['COUPLE', 'FAMILY', 'FRIENDS', 'WORK'])[((l - 1) % 4) + 1],
  ((l - 1) * 10) + 1,
  0, 'ACTIVE', 'READ_WRITE', 'NONE'
FROM generate_series(1, 1000) AS g(l)
ORDER BY l;

-- ---------------------------------------------------------------------------
-- Lobby membership (10,000 rows): user u belongs to lobby ceil(u/10)
-- ---------------------------------------------------------------------------
INSERT INTO lobby_members (lobby_id, user_id)
SELECT ((u - 1) / 10) + 1, u
FROM generate_series(1, 10000) AS g(u)
ORDER BY u;

-- ---------------------------------------------------------------------------
-- Entitlements (1,000 billing_subscriptions): one ACTIVE PRO subscription per
-- lobby owner.
--
-- EntitlementService.FREE caps a billing account at 1 lobby / 4 members; PRO
-- raises that to 10 lobbies / 20 members (EntitlementService.java). Every
-- fixture lobby has 10 members, so every owner needs PRO, or the dataset
-- would describe a state the product's own entitlement rules forbid a real
-- Free owner from reaching.
--
-- EffectivePlanResolver.grantsPaidAccess checks `status = ACTIVE AND
-- current_period_end.isAfter(now)` against the *real* wall-clock Instant.now()
-- at request time -- not against this fixture's fictional 2026-01-01..08
-- event window. current_period_end is therefore set far in the real-world
-- future (2030-01-01), independent of the event window, so the subscription
-- stays valid for as long as this experiment could plausibly run, however
-- many times the dataset is regenerated and reused across architecture
-- states S0-S3 and Task 03's load-test sessions.
-- ---------------------------------------------------------------------------
INSERT INTO billing_subscriptions (
  billing_account_id, provider, provider_subscription_id, plan_code,
  current_price_code, status, current_period_start, current_period_end,
  provider_updated_at, last_synced_at, version, created_at, updated_at)
SELECT
  ba.id,
  'sandbox',
  'fixture-sub-' || lpad(l.owner_id::text, 5, '0'),
  'PRO',
  'PRO_YEARLY',
  'ACTIVE',
  TIMESTAMPTZ '2026-01-01T00:00:00Z',
  TIMESTAMPTZ '2030-01-01T00:00:00Z',
  TIMESTAMPTZ '2026-01-01T00:00:00Z',
  TIMESTAMPTZ '2026-01-01T00:00:00Z',
  0,
  TIMESTAMPTZ '2026-01-01T00:00:00Z',
  TIMESTAMPTZ '2026-01-01T00:00:00Z'
FROM lobbies l
JOIN billing_accounts ba ON ba.owner_user_id = l.owner_id
WHERE l.id BETWEEN 1 AND 1000
ORDER BY l.id;

-- ---------------------------------------------------------------------------
-- Events (500,000): 50 per user, generated as 25 deterministic pairs.
--
-- Temporal distribution: each pair index p_idx (0..24) owns a fixed
-- 24,192-second slot (604,800 / 25, dividing exactly -- 604,800s is the fixed
-- 7-day window), so pair 0 falls in [0, 24192)s of the window, pair 1 in
-- [24192, 48384)s, and so on through pair 24. A deterministic per-(seed, user,
-- pair) jitter of 0-1,499 seconds (fixture_hash offset +0) moves the pair's
-- actual start within its own slot, so two users (or two pairs) never land on
-- exactly the same instant.
--
-- This replaces an earlier formula, base_offset_seconds = (u_id * C + p_idx *
-- 97) % 572400, whose p_idx term (97s) was negligible next to the modulus: for
-- a fixed user, all 25 pairs differed only by multiples of 97s, i.e. by at
-- most 24*97 = 2,328s (~39 minutes) -- so a user's entire 50-event week was
-- concentrated in one ~39-minute band instead of spread across the window.
--
-- Slot-margin proof (why no pair's events can spill past its own slot or past
-- the window end): the worst case is pair_class 2 (wide gap), whose total
-- span from start1 to end2 is at most dur1_max(44min) + gap_max(300min) +
-- dur2_max(30min) = 374min = 22,440s. Adding the maximum jitter (1,499s) gives
-- 23,939s, which is still under the 24,192s slot width (253s of margin). For
-- the final pair (p_idx = 24), the slot starts at 24*24192 = 580,608s and ends
-- at the window's own end (604,800s); 580,608 + 23,939 = 604,547s, 253s short
-- of the window boundary, so sql/20-validate.sql's interval-validity check
-- always passes by construction, for every user, at every pair index.
-- ---------------------------------------------------------------------------
WITH params AS (
  SELECT 424242::bigint AS seed
),
pairs AS (
  SELECT
    u.u_id,
    p.p_idx,
    (p.p_idx % 3) AS pair_class,
    (p.p_idx * 24192) AS slot_start_seconds,
    floor(fixture_hash(prm.seed, u.u_id, p.p_idx * 4 + 0) * 1500)::int AS jitter_seconds,
    -- Durations are kept short (15-45 / 10-30 min, ~12% busy per user) so that the UNION of
    -- all 10 lobby members' busy time still leaves substantial, meaningful free time at the
    -- lobby level for /free-slots -- see README.md "Event density" for the derivation.
    (15 + floor(fixture_hash(prm.seed, u.u_id, p.p_idx * 4 + 1) * 31))::int AS dur1_minutes,
    fixture_hash(prm.seed, u.u_id, p.p_idx * 4 + 2) AS gap_hash,
    (10 + floor(fixture_hash(prm.seed, u.u_id, p.p_idx * 4 + 3) * 21))::int AS dur2_minutes
  FROM generate_series(1, 10000) AS u(u_id)
  CROSS JOIN generate_series(0, 24) AS p(p_idx)
  CROSS JOIN params prm
),
pairs_t1 AS (
  SELECT
    u_id, p_idx, pair_class, dur2_minutes,
    (TIMESTAMPTZ '2026-01-01T00:00:00Z'
       + ((slot_start_seconds + jitter_seconds) || ' seconds')::interval) AS start1,
    (TIMESTAMPTZ '2026-01-01T00:00:00Z'
       + ((slot_start_seconds + jitter_seconds) || ' seconds')::interval
       + (dur1_minutes || ' minutes')::interval) AS end1,
    -- dur1_minutes + dur2_minutes is always >= 25 (15+10), strictly greater than the largest
    -- class-0 overlap (20), so the overlap case below always keeps start1 < start2 < end1 <
    -- end2, i.e. a genuine, guaranteed overlap -- see README.md "Guaranteed overlap proof".
    CASE pair_class
      WHEN 0 THEN (5 + floor(gap_hash * 16))::int   -- overlap minutes (subtract from end1)
      WHEN 1 THEN (5 + floor(gap_hash * 56))::int   -- short gap minutes (add to end1)
      -- Wide-gap max lowered from 360 to 300 minutes (range 120-300, i.e. 2-5h) so that
      -- dur1_max + gap_max + dur2_max + jitter_max always fits inside one 24,192s slot --
      -- see the "Slot-margin proof" above.
      ELSE (120 + floor(gap_hash * 181))::int
    END AS gap_minutes
  FROM pairs
),
pairs_t2 AS (
  SELECT
    u_id, p_idx, pair_class, start1, end1, dur2_minutes,
    CASE
      WHEN pair_class = 0 THEN end1 - (gap_minutes || ' minutes')::interval
      ELSE end1 + (gap_minutes || ' minutes')::interval
    END AS start2
  FROM pairs_t1
),
pairs_final AS (
  SELECT
    u_id, p_idx, start1, end1, start2,
    start2 + (dur2_minutes || ' minutes')::interval AS end2
  FROM pairs_t2
)
INSERT INTO events (title, location, shared, visibility, start_at, end_at, timezone,
                     reminder_minutes_before, lobby_id, owner_id, created_at, version)
SELECT
  'Fixture Event ' || u_id || '-' || (p_idx * 2 + s.slot),
  NULL,
  ((p_idx * 2 + s.slot) % 5) <> 0,
  CASE WHEN ((p_idx * 2 + s.slot) % 5) = 0 THEN 'PRIVATE' ELSE 'SHARED' END,
  CASE WHEN s.slot = 0 THEN start1 ELSE start2 END,
  CASE WHEN s.slot = 0 THEN end1 ELSE end2 END,
  'UTC',
  NULL,
  ((u_id - 1) / 10) + 1,
  u_id,
  TIMESTAMPTZ '2026-01-01T00:00:00Z',
  0
FROM pairs_final
CROSS JOIN generate_series(0, 1) AS s(slot)
ORDER BY u_id, p_idx, s.slot;

-- Freshly bulk-loaded tables have no statistics yet, so the planner can fall back to a
-- pessimistic default row-count estimate and pick a pathologically slow nested-loop plan for
-- sql/20-validate.sql's membership/ownership NOT EXISTS checks (observed: a check that should
-- take well under a second instead ran for minutes). ANALYZE here makes validation's plan
-- choice deterministic and fast instead of depending on autovacuum's timing.
ANALYZE users, lobbies, lobby_members, events, billing_accounts, user_roles, billing_subscriptions;
