# Architecture-state-fitness: deterministic test-data generator (Task 02)

This directory implements [Task 02 — Deterministic test-data generator](../../docs/research/experiment/architecture-state-fitness/02-test-data-generator.md)
for the architecture-state-fitness experiment
([Task 01](../../docs/research/experiment/architecture-state-fitness/01-architecture-states.md),
[Task 03](../../docs/research/experiment/architecture-state-fitness/03-k6-load-scenarios.md)).
It generates one reproducible synthetic scheduling dataset, used unchanged across all four
source-state snapshots (S0-S3) and every k6 run, in a dedicated, isolated local database that is
never shared with the product database or any other environment.

This is a fixture generator for a scientific experiment, not a product feature, not a database
migration, and not a weakening of any auth/authorization/privacy rule. It never writes to the
product database (`lineddb` on port 5432) and never touches `main`.

## Fixed dataset (per Task 02's specification)

| Parameter | Value |
|---|---:|
| Users | 10,000 |
| Lobbies (groups) | 1,000 |
| Distinct members per lobby, owner included | 10 |
| Events per user | 50 |
| Total events | 500,000 |
| Event window | `2026-01-01T00:00:00Z` .. `2026-01-08T00:00:00Z` (fixed, UTC, matches `load-tests/k6/load-test-baseline.js`'s `EVENT_WINDOW`) |
| Fixed seed | `424242` |

## Quick start

Requires Docker, Node.js (no npm dependencies -- zero-dependency ESM scripts), and a JDK 21
install somewhere `/usr/libexec/java_home -v 21` (macOS) or your own `JAVA_HOME` can find
(Gradle 8.14 cannot run on a newer JDK; see "Known limitations").

```bash
cd backend/lined/load-tests/architecture-state-fitness

node scripts/generate.mjs           # build dataset end to end (~1-3 min incl. Gradle)
node scripts/verify-endpoints.mjs   # exercise both Task 03 target GET endpoints
node scripts/validate.mjs           # re-validate + recompute checksum without regenerating
node scripts/stop-backend.mjs       # stop the backend (leaves the database running)
node scripts/reset.mjs              # truncate fixture tables, ready for regeneration
node scripts/reset.mjs --full       # also remove the dedicated container + volume
```

`node --test scripts/lib/*.test.mjs` runs the unit tests for the JWT helper (the only nontrivial
piece of hand-written logic in this harness; everything else is declarative SQL or thin
orchestration).

## Why direct SQL, not the HTTP API

Task 02 explicitly asks for "an efficient implementation that can populate the complete dataset
without excessive memory consumption or unnecessary application requests." Provisioning 500,000
events through `POST /api/calendar/events` would mean 500,000+ authenticated HTTP round trips
(plus 11,000 for users/lobbies/memberships), which is both far slower and no more faithful to the
schema than direct SQL, given the Flyway-owned schema is validated. `sql/10-generate.sql` instead
does the whole generation in a handful of set-based `INSERT ... SELECT` statements driven by
`generate_series`, which inserts all 500,000 events in about **9 seconds** end to end (measured;
see "Actual validation results" below) and is Hibernate/HTTP-layer-free.

What is *not* bypassed: Flyway. `scripts/generate.mjs` starts the real backend
(`./gradlew bootRun`) against the dedicated database before running any fixture SQL, so the real
`db/migration/*.sql` files (not a hand-rolled copy) create the schema and seed the reference data
(roles, billing plans, feature flags) exactly as they would in any other environment. This also
means the same database is immediately usable by Task 03's k6 runs, which need the real backend
running against it anyway.

## Generation algorithm

### Membership: a deterministic partition

Users `(n-1)*10+1 .. n*10` are the 10 distinct members of lobby `n`; the lobby owner is always
the lowest-id member of its own block. This is a deliberate simplification: Task 02 requires "10
distinct users per group, including the owner" but does not require any user to belong to more
than one group. A clean partition satisfies every explicit requirement (exact counts,
distinctness, referential integrity) with pure arithmetic and no sampling, which is both maximally
efficient and trivially auditable. It also means `lobby_members` has exactly 10,000 rows -- one
per user, which doubles as a strong sanity check in `sql/20-validate.sql`.

### Events: 25 deterministic pairs per user

Each user's 50 events are built as 25 pairs. Pair `p`'s class, `p % 3`, decides the relationship
between its two events:

| `p % 3` | Relationship | Guarantees |
|---|---|---|
| 0 (9 of 25 pairs) | second event starts 5-20 min before the first ends | a genuine overlap -- a conflict |
| 1 (8 of 25 pairs) | 5-60 minute gap after the first event ends | a short, non-overlapping gap |
| 2 (8 of 25 pairs) | 2-6 hour gap after the first event ends | a wide, meaningful free interval |

Event durations are deliberately short (15-45 minutes for the first event of a pair, 10-30 for
the second), giving each user only ~12% busy-time density over the week. See "Event density"
below for why this matters at the lobby (aggregate) level, not just per user.

Every 5th event (`eventIndex % 5 == 0`) is `PRIVATE`; the rest are `SHARED` -- an 80/20 split
chosen so both visibility branches of `EventAccessPolicy`/`EventConflictAnalyzer`/
`FreeSlotCalculator` are exercised by every single user and every single lobby, not just
"somewhere in the dataset."

All of the above is pure arithmetic over `(seed, user id, pair index)` -- no PostgreSQL
`random()`/`setseed()` is used anywhere (see `sql/00-functions.sql`'s `fixture_hash`), so the
dataset is reproducible across PostgreSQL versions and not dependent on statement execution
order, both of which `random()` is not.

### Guaranteed overlap proof

For a class-0 pair: `start1 = end1 - dur1`, `start2 = end1 - gap`, `end2 = start2 + dur2`, with
`dur1 in [15,45]`, `dur2 in [10,30]`, `gap in [5,20]`. Two intervals `[start1,end1)` and
`[start2,end2)` overlap iff `start1 < end2 AND start2 < end1`.

* `start2 < end1`: `end1 - gap < end1` is always true for `gap > 0`.
* `start1 < end2`: expands to `dur1 + dur2 > gap`. Since `dur1 >= 15` and `dur2 >= 10`,
  `dur1 + dur2 >= 25 > 20 >= gap`, which always holds.

So every class-0 pair overlaps by construction, for every user, in every lobby --
`sql/20-validate.sql` does not assert this directly (it is a mathematical invariant of the
formulas, not a runtime property that can regress independently), but
`scripts/verify-endpoints.mjs` confirms conflicts are actually returned by the real
`EventConflictAnalyzer` sweep for sampled lobbies.

### Event density: why aggregate (lobby-level) free time matters, not just per-user

`GET /api/lobbies/{id}/free-slots` computes free time across *all 10 members of a lobby at once*
(`EventServiceImpl.findFreeSlots` -> `EventRepository.findBusyForMemberIds`), merging every
member's busy intervals (including their private ones, which still block their own time without
being disclosed). If each user were busy anywhere close to 100% of their own 50-event week, the
*union* of 10 members' busy time would saturate the whole window, leaving no meaningful free
slots at the lobby level even though each individual user's calendar still had the conflicts the
spec asks for.

This was caught empirically during development (see "Known limitations" for the earlier, wrong
duration ranges) by literally replicating `FreeSlotCalculator`'s sweep in Node against a generated
lobby and measuring the result, not by assuming the arithmetic would work out:

* Lobby 1 (10 members, 500 events): **54 free slots totaling ~127 of the 168 window hours (76%
  free)**.
* The same lobby's events, run through a replica of `EventConflictAnalyzer`'s sweep, produce
  **4,552 conflict pairs**.

Both numbers are comfortably nonzero and realistic (not a degenerate all-busy or all-free
dataset), which is what `scripts/verify-endpoints.mjs` checks for real, against the real
endpoints, for a sample of lobbies.

### Fixed window

The window `2026-01-01T00:00:00Z` .. `2026-01-08T00:00:00Z` is the existing load-test baseline's
fixed period (`load-tests/k6/load-test-baseline.js`'s `EVENT_WINDOW`), reused as Task 02
instructs ("Use the existing load-test baseline's fixed period ... if supported by current
APIs"). It is supported: no endpoint involved enforces a maximum window size.

## Generated data (not committed)

| Table | Rows | Notes |
|---|---:|---|
| `users` | 10,000 | `fixture_user_00001@fixture.lined.test` .. `fixture_user_10000@...`; password column holds a labeled, non-functional placeholder -- login is never used (see "Secrets") |
| `user_roles` | 10,000 | `ROLE_USER` for every fixture user |
| `billing_accounts` | 10,000 | one `PERSONAL`/`ACTIVE` account per user, mirroring `V20260905_135102__backfill_personal_billing_accounts.sql`'s invariant for real users |
| `lobbies` | 1,000 | type cycles `COUPLE/FAMILY/FRIENDS/WORK` |
| `lobby_members` | 10,000 | 10 per lobby, owner included (see "Membership" above) |
| `events` | 500,000 | 50 per user; 80% `SHARED` / 20% `PRIVATE` |

IDs are deterministic because the generator only ever runs against a freshly migrated, empty
database (users 1..10000, lobbies 1..1000, in insertion order) -- this is enforced by a guard at
the top of `sql/10-generate.sql` that refuses to run if `users` already has rows, so **re-running
the generator never silently appends duplicate data**; run `scripts/reset.mjs` first.

## Validation (`sql/20-validate.sql`)

Run automatically by `scripts/generate.mjs` and again, standalone, by `scripts/validate.mjs`.
Raises a SQL exception (nonzero `psql` exit code) on the first failing check:

* Exact counts: 10,000 users, 1,000 lobbies, 10,000 `lobby_members`, 500,000 events.
* Every lobby has exactly 10 distinct members; the owner is always one of them.
* No user belongs to more than one fixture lobby (partition invariant).
* Every fixture user owns exactly 50 events; every lobby has exactly 500.
* Every event's `start_at < end_at`, both inside `[2026-01-01, 2026-01-08)`.
* Every event's owner is a member of the event's own lobby (referential + logical integrity,
  on top of the FK constraints that already make an orphaned row impossible).
* Only `PRIVATE`/`SHARED` visibility values are used.

An `ANALYZE` runs at the end of `sql/10-generate.sql` specifically so these checks run in well
under a second on a freshly loaded table; see "Known limitations" for why this matters.

## Canonical logical-data checksum (`sql/30-checksum.sql`)

One `md5` digest combining a per-table `md5` (in this fixed order: `users`, `lobbies`,
`lobby_members`, `events`), each computed from a fixed set of canonical columns concatenated in
id order:

| Table | Canonical columns (in order) |
|---|---|
| `users` | `id, username, email` |
| `lobbies` | `id, name, lobby_type, owner_id` |
| `lobby_members` | `lobby_id, user_id` |
| `events` | `id, lobby_id, owner_id, visibility, epoch(start_at), epoch(end_at)` |

`version`, `created_at`/`updated_at`, the legacy `shared` boolean mirror, `timezone`, `location`
and `title` are intentionally excluded: they are either fixed constants (so including them adds
nothing) or incidental metadata, not part of the dataset's logical identity. This is the
"canonical columns and ordering" Task 02 asks the generator to document so a byte-for-byte
database dump comparison is never required.

## Reproducibility: actual result

Measured during development (three independent runs against a freshly migrated database,
truncate-and-regenerate between each):

```
Run 1 (first generation):        checksum = c928232c3702b10f38c54ada604095c6
Run 2 (reset + regenerate):      checksum = c928232c3702b10f38c54ada604095c6   (MATCH)
Run 3 (reset + regenerate, with
  the ANALYZE fix applied):      checksum = c928232c3702b10f38c54ada604095c6   (MATCH)
```

The same seed and configuration reproduce the same canonical checksum every time, and
`scripts/validate.mjs` automates this comparison against `output/workload-manifest.json`.

## Workload input manifest

`scripts/generate.mjs` writes `output/workload-manifest.json` (gitignored -- see "Secrets and
generated data are never committed" below):

```json
{
  "generatedAt": "2026-...",
  "seed": 424242,
  "window": { "from": "2026-01-01T00:00:00Z", "to": "2026-01-08T00:00:00Z" },
  "counts": { "users": 10000, "lobbies": 1000, "lobbyMembers": 10000,
              "membersPerLobby": 10, "eventsPerUser": 50, "totalEvents": 500000 },
  "checksum": "<md5>",
  "generatorVersion": "<git short sha>[-dirty]",
  "schemaVersion": "<flyway_schema_history version:checksum pairs>",
  "generationDurationMs": 9000,
  "workload": [
    { "lobbyId": 1, "ownerId": 1, "memberIds": [1,2,3,4,5,6,7,8,9,10] },
    { "lobbyId": 2, "ownerId": 11, "memberIds": [11,12,...,20] },
    "... 1000 entries ..."
  ]
}
```

`workload` is exactly the "fixture member identifiers, lobby identifiers and request time
windows" mapping Task 02 and Task 03 need: for any lobby id, its owner and all 10 member ids are
right there, and the fixed request window is the top-level `window`.

## Secrets and generated data are never committed

* `output/` (the manifest, `secrets.local.json`, `backend.log`, `backend.pid`) is gitignored.
  This is "generated bulk data and local raw results," not source.
* `scripts/generate.mjs` generates three fresh, random, local-only secrets every run
  (`lined.security.jwt.secret`, `lined.auth.reset-token-secret`,
  `lined.rate-limit.key-secret`) and starts the backend with them. They are written only to
  `output/secrets.local.json` so `scripts/verify-endpoints.mjs` can mint matching tokens in the
  same run; they are never committed and never reused across runs.
* The `users.password` column holds a fixed, obviously-labeled, non-functional string
  (`FIXTURE-SYNTHETIC-NOT-A-REAL-CREDENTIAL`). The real login flow (`POST /api/auth/login`,
  which would need to verify that password against a real BCrypt hash) is never exercised by
  this harness or by Task 03 -- see "Access tokens" below.

### Access tokens

Task 03 explicitly allows "an approved local-only fixture provisioning helper that preserves
claim validation" as an alternative to the real login flow. `scripts/lib/jwt.mjs` is that helper:
a zero-dependency HS256 signer that produces the *exact* claim set
`io.backend.lined.auth.service.JwtTokenService` does (`sub`, `iss`, `aud` as a one-element list,
`iat`, `exp`, `jti`), signed with the same secret the backend was started with. `SecurityConfig`'s
`JwtClaimValidator` chain (issuer equals, audience contains, subject is a positive integer,
`iat`/`exp`/`jti` present) accepts a token minted this way exactly as it would accept one from a
real login -- nothing is weakened or bypassed in the validation chain itself, only the (irrelevant
to this dataset) BCrypt password check is skipped.

Access tokens are short-lived (`PT15M`, same as production) and are minted fresh, in memory,
whenever `scripts/verify-endpoints.mjs` runs. **Task 03 must do the same**: mint/renew tokens
before each run rather than persisting one, exactly as its own spec already requires ("Verify
validity for the entire run ... Never disable auth or commit tokens").

## Isolation and safety

* `docker-compose.yml` is a dedicated Compose project (`-p architecture-state-fitness`), a
  dedicated container (`lined-architecture-state-fitness-db`), a dedicated volume
  (`lined_architecture_state_fitness_data`), and a loopback-only port (`127.0.0.1:55432`),
  entirely separate from the product's own `postgres-lineddb` project
  (`backend/lined/src/main/resources/database/docker-compose.yml`, port 5432).
* `sql/40-reset.sql` refuses to run unless `current_database() = 'architecture_state_fitness'`,
  so it can never be pointed at a shared, development, staging or production database by
  accident, even if invoked manually against the wrong connection.
* The generator never runs against a non-empty `users` table (see "Generated data" above), so it
  cannot corrupt an existing dataset by silently mixing runs.

## Commands

```bash
node scripts/generate.mjs           # generate (idempotency-guarded; refuses to run twice)
node scripts/validate.mjs           # re-validate + recompute + compare checksum
node scripts/verify-endpoints.mjs   # exercise both Task 03 GET endpoints + one privacy check
node scripts/reset.mjs              # truncate fixture tables (keeps container/volume/reference data)
node scripts/reset.mjs --full       # also docker compose down -v (dedicated container + volume)
node scripts/stop-backend.mjs       # stop the backend this harness started
```

## Actual validation results

* Generation: **500,000 events + 10,000 users + 1,000 lobbies + 10,000 memberships + 10,000
  billing accounts + 10,000 role grants** inserted by `sql/10-generate.sql` in **~9 seconds**
  (measured, three independent runs).
* `sql/20-validate.sql`: all checks pass (**0.58s** measured, after the `ANALYZE` fix below).
* Checksum reproducibility: identical `c928232c3702b10f38c54ada604095c6` across three independent
  generate/reset cycles (see "Reproducibility: actual result" above).
* Endpoint content: lobby 1's 500 events produce 54 free slots (~127h/168h free) and 4,552
  conflict pairs when run through faithful replicas of `FreeSlotCalculator` and
  `EventConflictAnalyzer`'s own sweep algorithms -- confirmed again, for real, through the live
  endpoints, by `scripts/verify-endpoints.mjs`.

## Known limitations

* **Membership is a clean partition, not overlapping group membership.** Each fixture user
  belongs to exactly one lobby. This satisfies every explicit Task 02 requirement but is a
  simplification relative to the product, where a real user can belong to several lobbies. If a
  later task needs cross-lobby membership as an experimental variable, this generator would need
  a different (non-partitioned) membership scheme -- out of scope here per Task 02's "Do not
  introduce other workload sizes or datasets as additional experimental factors."
* **First duration ranges were wrong and were caught only by empirical measurement, not by
  inspection.** An earlier version used 30-120/20-80 minute durations (~31% busy per user), which
  the math suggested would be fine but which, once replicated against the real
  `FreeSlotCalculator` sweep, nearly saturated the week once 10 members' busy time was merged
  (near-zero free slots for some lobbies). The current 15-45/10-30 minute ranges (~12% busy per
  user, measured 54 free slots / 76% free time for lobby 1) were chosen after, and verified by,
  that replication -- see "Event density" above. This is recorded here as a limitation of
  analysis, not of the delivered generator: the shipped ranges are measured, not merely argued.
* **`sql/20-validate.sql` was observed to take minutes, not sub-second, immediately after a bulk
  load with no `ANALYZE`** (stale planner statistics on a freshly loaded 500,000-row table caused
  a nested-loop plan for an otherwise-trivial `NOT EXISTS` check). Fixed by adding an explicit
  `ANALYZE` at the end of `sql/10-generate.sql` rather than relying on autovacuum's timing; the
  0.58s figure above is with that fix in place. Documented here because it is exactly the kind of
  regression a later edit to the generator could silently reintroduce by skipping the `ANALYZE`.
* **Gradle 8.14 cannot run on a JDK newer than it supports.** This machine's default `JAVA_HOME`
  was a JDK 26 install, under which `./gradlew` fails immediately with "Unsupported class file
  major version 70." `scripts/lib/backend.mjs` works around this with a best-effort
  `/usr/libexec/java_home -v 21` lookup (macOS-only, matching this experiment's fixed host per
  Task 03 §"Local environment": a MacBook Pro M1 Pro). On a non-macOS host, or one with no JDK 21
  installed, set `JAVA_HOME` to a JDK 21 install yourself before running `scripts/generate.mjs`.
* **No automated test exercises the SQL generator itself** (only `scripts/lib/jwt.mjs` has
  `node:test` unit tests). The generator was validated empirically as described above and is
  re-validated by `sql/20-validate.sql` on every run, but there is no CI job that runs
  `scripts/generate.mjs` end to end (it needs Docker and a multi-minute Gradle boot, which is a
  poor fit for the existing `./gradlew check` quality-gate pipeline). This mirrors how
  `load-tests/k6/*` and `load-tests/runtime-scenarios/*` are already excluded from
  `./gradlew check`.
* **`generatorVersion` in the manifest is a working-tree git SHA, not a published release.**
  Task 02 asks for a "generator commit/version"; since this generator is typically run from an
  uncommitted or in-progress worktree state, the manifest records `<short-sha>-dirty` when the
  harness directory has uncommitted changes, which is accurate but not as strong a provenance
  guarantee as a tag on a merged commit would be.

## Handoff to Task 03 / Task 04

* Fixed window: `2026-01-01T00:00:00Z` .. `2026-01-08T00:00:00Z` (`output/workload-manifest.json`'s
  `window`).
* Stable fixture identifiers: `output/workload-manifest.json`'s `workload` array (`lobbyId`,
  `ownerId`, `memberIds` for all 1,000 lobbies).
* Canonical checksum: `output/workload-manifest.json`'s `checksum`, reproducible via
  `scripts/validate.mjs`.
* Access tokens: mint with `scripts/lib/jwt.mjs`'s `mintAccessToken`, using the same
  `output/secrets.local.json` the backend under test was started with; re-mint before each run
  (`PT15M` TTL) rather than persisting one, per Task 03's own run protocol.
* Database: the dedicated `architecture_state_fitness` database inside the
  `lined-architecture-state-fitness-db` container (dedicated Compose project
  `architecture-state-fitness`, dedicated volume `lined_architecture_state_fitness_data`,
  loopback port `55432`). Task 03's four backend images should all be pointed at (copies of) this
  same database/volume so "restore the same fixture and verify the checksum" is possible between
  states, per Task 02 §"Implementation" point 6.
