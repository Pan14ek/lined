-- Architecture-state-fitness deterministic fixture generator (Task 02).
--
-- Produces exactly:
--   10,000 users            (ids 1..10000)
--   1,000 lobbies           (ids 1..1000)
--   10,000 lobby_members    (10 distinct members per lobby, owner included)
--   10,000 billing_accounts (one PERSONAL/ACTIVE account per fixture user)
--   10,000 user_roles       (ROLE_USER for every fixture user)
--   500,000 events          (50 per user)
--
-- Run only against a freshly migrated, EMPTY dedicated database. This script
-- refuses to run if the users table already has rows, so re-running it never
-- silently appends duplicate data; run sql/40-reset.sql first.
--
-- See README.md "Generation algorithm" for the full rationale. Summary:
--   * Membership is a deterministic partition: users (n-1)*10+1 .. n*10 are the
--     10 distinct members of lobby n, and the lobby owner is always the first
--     (lowest-id) member of its block.
--   * Each user's event durations are short (15-45 and 10-30 minutes), so each
--     user is individually busy only ~12% of the week -- this keeps the UNION
--     of all 10 lobby members' busy time well short of saturating the week,
--     leaving substantial, meaningful free time at the lobby level.
--   * Each user's 50 events are 25 "pairs". Pair p's class (p % 3) decides the
--     relationship between its two events:
--       class 0 (p % 3 = 0): the second event overlaps the first (5-20 min
--         before the first event's end), guaranteeing a conflict.
--       class 1 (p % 3 = 1): a short 5-60 minute non-overlapping gap.
--       class 2 (p % 3 = 2): a wide 2-6 hour non-overlapping gap -- a
--         meaningful free interval.
--   * Every 5th event (index % 5 = 0) is PRIVATE; the rest are SHARED.
--   * All timestamps fall inside the fixed window
--     [2026-01-01T00:00:00Z, 2026-01-08T00:00:00Z).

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
WHERE u.id BETWEEN 1 AND 10000;

INSERT INTO billing_accounts (owner_user_id, type, status, version, created_at, updated_at)
SELECT id, 'PERSONAL', 'ACTIVE', 0,
       TIMESTAMPTZ '2026-01-01T00:00:00Z', TIMESTAMPTZ '2026-01-01T00:00:00Z'
FROM users
WHERE id BETWEEN 1 AND 10000;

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
FROM generate_series(1, 10000) AS g(u);

-- ---------------------------------------------------------------------------
-- Events (500,000): 50 per user, generated as 25 deterministic pairs.
-- ---------------------------------------------------------------------------
WITH params AS (
  SELECT 424242::bigint AS seed
),
pairs AS (
  SELECT
    u.u_id,
    p.p_idx,
    (p.p_idx % 3) AS pair_class,
    ((u.u_id * 2654435761 + p.p_idx * 97) % 572400) AS base_offset_seconds,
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
    (TIMESTAMPTZ '2026-01-01T00:00:00Z' + (base_offset_seconds || ' seconds')::interval)
      AS start1,
    (TIMESTAMPTZ '2026-01-01T00:00:00Z' + (base_offset_seconds || ' seconds')::interval
       + (dur1_minutes || ' minutes')::interval) AS end1,
    -- dur1_minutes + dur2_minutes is always >= 25 (15+10), strictly greater than the largest
    -- class-0 overlap (20), so the overlap case below always keeps start1 < start2 < end1 <
    -- end2, i.e. a genuine, guaranteed overlap -- see README.md "Guaranteed overlap proof".
    CASE pair_class
      WHEN 0 THEN (5 + floor(gap_hash * 16))::int   -- overlap minutes (subtract from end1)
      WHEN 1 THEN (5 + floor(gap_hash * 56))::int   -- short gap minutes (add to end1)
      ELSE (120 + floor(gap_hash * 241))::int        -- wide gap minutes (add to end1)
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
CROSS JOIN generate_series(0, 1) AS s(slot);

-- Freshly bulk-loaded tables have no statistics yet, so the planner can fall back to a
-- pessimistic default row-count estimate and pick a pathologically slow nested-loop plan for
-- sql/20-validate.sql's membership/ownership NOT EXISTS checks (observed: a check that should
-- take well under a second instead ran for minutes). ANALYZE here makes validation's plan
-- choice deterministic and fast instead of depending on autovacuum's timing.
ANALYZE users, lobbies, lobby_members, events, billing_accounts, user_roles;

