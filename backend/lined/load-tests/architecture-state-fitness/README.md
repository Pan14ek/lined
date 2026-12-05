# Architecture-state-fitness: deterministic test-data generator (Task 02)

This directory implements [Task 02 — Deterministic test-data generator](../../docs/research/experiment/architecture-state-fitness/02-test-data-generator.md)
for the architecture-state-fitness experiment
([Task 01](../../docs/research/experiment/architecture-state-fitness/01-architecture-states.md),
[Task 03](../../docs/research/experiment/architecture-state-fitness/03-k6-load-scenarios.md)).
It generates one reproducible synthetic scheduling dataset, used unchanged across all four
source-state snapshots (S0-S3, see [Task 01's state manifest](../../docs/research/experiment/architecture-state-fitness/state-manifest.md))
and every k6 run, in a dedicated, isolated local database that is never shared with the product
database or any other environment.

This is a fixture generator for a scientific experiment, not a product feature, not a database
migration, and not a weakening of any auth/authorization/privacy/entitlement rule. It never
writes to the product database (`lineddb` on port 5432) and never touches `main`.

> **This revision (PR review round)** fixes four issues a review of the initial implementation
> raised: fixture lobby owners did not hold the billing entitlement their 10-member lobbies
> actually require (see "Entitlements"); a user's 50 events were concentrated in a ~39-minute
> band instead of spread across the week (see "Temporal distribution"); event-id assignment
> relied on implicit SQL ordering, and the checksum/validation did not cover entitlement-affecting
> rows (see "Determinism and the canonical checksum"); and the local orchestration scripts could
> overwrite secrets or leave a competing backend process running on a repeat run (see "Local
> environment isolation"). Every section below reflects the fixed generator; the old numbers are
> not reused anywhere.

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

These dimensions are unchanged from the original implementation and from Task 02's approved
scope; nothing in this revision changes a count, the seed, or the window.

## Quick start

Requires Docker, Node.js (no npm dependencies -- zero-dependency ESM scripts), and a JDK 21
install somewhere `/usr/libexec/java_home -v 21` (macOS) or your own `JAVA_HOME` can find
(Gradle 8.14 cannot run on a newer JDK; see "Known limitations").

```bash
cd backend/lined/load-tests/architecture-state-fitness

node scripts/generate.mjs           # build dataset end to end (~1-3 min incl. Gradle)
node scripts/verify-endpoints.mjs   # exercise both Task 03 target GET endpoints
node scripts/validate.mjs           # re-validate + recompute checksum without regenerating
node scripts/stop-backend.mjs       # stop the temporary host-side backend (see "Local environment isolation")
node scripts/reset.mjs              # truncate fixture tables, ready for regeneration
node scripts/reset.mjs --full       # also remove the dedicated container + volume
node scripts/experiment.mjs diagnose --rps 25
node scripts/experiment.mjs calibrate --amendment A1 [--resume]
```

`node --test scripts/lib/*.test.mjs` runs the unit tests for the JWT helper (the only nontrivial
piece of hand-written logic in this harness; everything else is declarative SQL or thin
orchestration).

## Why direct SQL, not the HTTP API

Task 02 explicitly asks for "an efficient implementation that can populate the complete dataset
without excessive memory consumption or unnecessary application requests." Provisioning 500,000
events through `POST /api/calendar/events` would mean 500,000+ authenticated HTTP round trips
(plus 11,000+ for users/lobbies/memberships/subscriptions), which is both far slower and no more
faithful to the schema than direct SQL, given the Flyway-owned schema is validated. `sql/10-generate.sql`
instead does the whole generation in a handful of set-based `INSERT ... SELECT` statements driven
by `generate_series`, which inserts all 500,000 events in about **9 seconds** end to end (measured;
see "Actual validation results" below) and is Hibernate/HTTP-layer-free.

What is *not* bypassed: Flyway. `scripts/generate.mjs` starts a real backend
(`./gradlew bootRun`) against the dedicated database before running any fixture SQL, so the real
`db/migration/*.sql` files (not a hand-rolled copy) create the schema and seed the reference data
(roles, billing plans, feature flags) exactly as they would in any other environment.

### This temporary host-side backend is not one of Task 01/Task 03's Docker images

`scripts/generate.mjs`/`verify-endpoints.mjs` start `./gradlew bootRun` directly on the host,
bound to loopback only (`SERVER_ADDRESS=127.0.0.1`, see "Local environment isolation"). This
process exists for exactly two purposes: letting Flyway create the real schema against the
dedicated database, and letting `scripts/lib/jwt.mjs`-minted tokens be checked against the real,
unmodified `SecurityConfig` filter chain while fixtures are generated/verified. **It is not one of
the four `lined-architecture-state:sN-<sha>` Docker images Task 01 built, and it is never the
backend Task 03 measures.** Task 03's k6 runs are expected to start their own measured backend
(one of the S0-S3 Docker images) pointed at this same dedicated database/volume; this harness's
own backend should be stopped first (`node scripts/stop-backend.mjs`) so the two processes are
never both bound to the same database at once. See "Handoff to Task 03 / Task 04" below for the
exact sequence.

## Generation algorithm

### Membership: a deterministic partition

Users `(n-1)*10+1 .. n*10` are the 10 distinct members of lobby `n`; the lobby owner is always
the lowest-id member of its own block. This is a deliberate simplification: Task 02 requires "10
distinct users per group, including the owner" but does not require any user to belong to more
than one group. A clean partition satisfies every explicit requirement (exact counts,
distinctness, referential integrity) with pure arithmetic and no sampling, which is both maximally
efficient and trivially auditable. It also means `lobby_members` has exactly 10,000 rows -- one
per user, which doubles as a strong sanity check in `sql/20-validate.sql`.

### Entitlements: fixture lobby owners hold a synthetic, active PRO subscription

`EntitlementService.FREE` caps a billing account at 1 lobby with up to 4 members;
`EntitlementService.PRO` raises that to 10 lobbies with up to 20 members each
(`src/main/java/io/backend/lined/entitlement/application/EntitlementService.java`). Every fixture
lobby has 10 members -- a state a real Free owner's billing account could never legitimately
reach, and one `LimitEvaluator` would reject outright for a live write
(`LOBBY_MEMBER_LIMIT_EXCEEDED`). The original generator produced 10-member lobbies owned by
billing accounts with no subscription at all, which `EffectivePlanResolver` resolves to the
implicit Free plan -- a self-inconsistent fixture state.

The fix: `sql/10-generate.sql` inserts one `billing_subscriptions` row per lobby owner (1,000
rows), `status = 'ACTIVE'`, `plan_code = 'PRO'`, referencing `billing_plans`/`billing_prices`'
real seeded codes (`PRO`, `PRO_YEARLY`). `EffectivePlanResolver.grantsPaidAccess` checks `status =
ACTIVE AND current_period_end.isAfter(now)` against the **real wall-clock** `Instant.now()` at
request time, not against this fixture's fictional `2026-01-01..08` event window -- so
`current_period_end` is deliberately set in the real-world future (`2030-01-01T00:00:00Z`),
independent of the event window, so the subscription stays valid for as long as this experiment
could plausibly run, across however many regenerations and across all four architecture states.

`sql/20-validate.sql` now asserts, for every one of the 1,000 lobbies: the owner has exactly one
`billing_subscriptions` row, it is `PRO`/`ACTIVE`, and `current_period_end > NOW()` (checked
dynamically at validation time, mirroring `EffectivePlanResolver`'s own logic exactly, rather than
hard-coding "2030 is far enough" as an assumption).

### Events: 25 deterministic pairs per user

Each user's 50 events are built as 25 pairs. Pair `p`'s class, `p % 3`, decides the relationship
between its two events:

| `p % 3` | Relationship | Guarantees |
|---|---|---|
| 0 (9 of 25 pairs) | second event starts 5-20 min before the first ends | a genuine overlap -- a conflict |
| 1 (8 of 25 pairs) | 5-60 minute gap after the first event ends | a short, non-overlapping gap |
| 2 (8 of 25 pairs) | 2-5 hour gap after the first event ends | a wide, meaningful free interval |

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

### Temporal distribution: spreading a user's pairs across the whole window

The original formula was `base_offset_seconds = (u_id * 2654435761 + p_idx * 97) % 572400`. For
one fixed user, successive pairs (`p_idx` 0..24) differed only by multiples of 97 seconds --
`24 * 97 = 2,328` seconds, **about 39 minutes** -- so every one of a user's 50 events fell inside a
single ~39-minute band, regardless of the user's own ~12% weekly busy density. That is not "events
distributed across a fixed seven-day UTC interval" at the per-user level, even though different
users' bands (set by the large multiplier on `u_id`) were scattered across the week.

The fix assigns each pair index its own fixed slot across the full 604,800-second (7-day) window:
`slot_width = 604800 / 25 = 24192` seconds (dividing exactly), so pair `p_idx` occupies
`[p_idx * 24192, (p_idx + 1) * 24192)`. A deterministic per-`(seed, user, pair)` jitter of 0-1,499
seconds (one more `fixture_hash` call, reusing the otherwise-unused `p_idx*4+0` hash offset) moves
the pair's actual start within its own slot, so no two users -- or two pairs of the same user --
land on exactly the same instant.

**Slot-margin proof** (why no pair can spill past its own slot or past the window end): the worst
case is pair class 2 (wide gap), whose span from `start1` to `end2` is at most `dur1_max(44min) +
gap_max(300min) + dur2_max(30min) = 374min = 22,440s`. Adding the maximum jitter (1,499s) gives
23,939s -- still under the 24,192s slot width, 253s of margin. The wide-gap range was narrowed from
the original `[120,360]` to `[120,300]` minutes specifically to make this margin hold; everything
else (durations, the overlap/short-gap ranges) is unchanged. For the final pair (`p_idx = 24`),
the slot starts at `24 * 24192 = 580,608`s and the window ends at `604,800`s; `580,608 + 23,939 =
604,547`s, 253s short of the boundary -- so `sql/20-validate.sql`'s interval-validity check always
passes by construction, for every user, at every pair index, not merely "in the runs measured so
far."

`sql/20-validate.sql` additionally asserts this structurally, not just by absence of an
out-of-window event: every fixture user's own earliest-start-to-latest-end span must cover at
least 5 of the window's 7 days (432,000 of 604,800 seconds) -- a wide, safe margin below the
near-full-week span the slot design actually produces, chosen so a future regression back toward
a narrow-band formula would fail this check long before it reintroduced the original bug.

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
`EventConflictAnalyzer` sweep for sampled lobbies. This proof is unaffected by the temporal
distribution and wide-gap-range fixes above: the overlap case (class 0) never used the wide-gap
range, and its own gap range (`[5,20]`) is unchanged.

### Event density: why aggregate (lobby-level) free time matters, not just per-user

`GET /api/lobbies/{id}/free-slots` computes free time across *all 10 members of a lobby at once*
(`EventServiceImpl.findFreeSlots` -> `EventRepository.findBusyForMemberIds`), merging every
member's busy intervals (including their private ones, which still block their own time without
being disclosed). If each user were busy anywhere close to 100% of their own 50-event week, the
*union* of 10 members' busy time would saturate the whole window, leaving no meaningful free
slots at the lobby level even though each individual user's calendar still had the conflicts the
spec asks for. The ~12% per-user busy density (unchanged by this revision -- only *where in the
week* that busy time falls changed) keeps the union well short of saturating the week; see "Actual
validation results" below for the measured, post-fix free-slot/conflict numbers for a sample
lobby.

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
| `billing_subscriptions` | 1,000 | one `PRO`/`ACTIVE` subscription per lobby owner, valid through `2030-01-01` (see "Entitlements" above) |
| `lobbies` | 1,000 | type cycles `COUPLE/FAMILY/FRIENDS/WORK` |
| `lobby_members` | 10,000 | 10 per lobby, owner included (see "Membership" above) |
| `events` | 500,000 | 50 per user; 80% `SHARED` / 20% `PRIVATE`; spread across the full 7-day window (see "Temporal distribution" above) |

IDs are deterministic because the generator only ever runs against a freshly migrated, empty
database **and every `INSERT ... SELECT` that feeds an identity/serial column carries an explicit
`ORDER BY`** (users, roles, billing accounts, lobbies, memberships, subscriptions, events) --
rather than relying on whatever row order an unordered `SELECT` happens to produce, which Postgres
does not guarantee. This is enforced by a guard at the top of `sql/10-generate.sql` that refuses
to run if `users` already has rows, so **re-running the generator never silently appends
duplicate data**; run `scripts/reset.mjs` first. The explicit ordering is what makes the
id-inclusive canonical checksum (below) reproducible run to run -- see "Reproducibility: actual
result."

## Validation (`sql/20-validate.sql`)

Run automatically by `scripts/generate.mjs` and again, standalone, by `scripts/validate.mjs`.
Raises a SQL exception (nonzero `psql` exit code) on the first failing check:

* Exact counts: 10,000 users, 1,000 lobbies, 10,000 `lobby_members`, 500,000 events, 10,000
  `ROLE_USER` grants, 10,000 `ACTIVE`/`PERSONAL` billing accounts, 1,000 `ACTIVE`/`PRO`
  subscriptions.
* Every lobby has exactly 10 distinct members; the owner is always one of them.
* No user belongs to more than one fixture lobby (partition invariant).
* Every lobby owner has exactly one `billing_subscriptions` row, `PRO`/`ACTIVE`, with
  `current_period_end > NOW()` checked **dynamically** against the real wall clock (see
  "Entitlements" above).
* Every fixture user owns exactly 50 events; every lobby has exactly 500.
* Every event's `start_at < end_at`, both inside `[2026-01-01, 2026-01-08)`.
* Every fixture user's own event span covers at least 5 of the 7 window days (temporal
  distribution structural check -- see "Temporal distribution" above).
* Every event's owner is a member of the event's own lobby (referential + logical integrity,
  on top of the FK constraints that already make an orphaned row impossible).
* Only `PRIVATE`/`SHARED` visibility values are used.

An `ANALYZE` runs at the end of `sql/10-generate.sql` specifically so these checks run in well
under a second on a freshly loaded table; see "Known limitations" for why this matters.

## Determinism and the canonical checksum (`sql/30-checksum.sql`)

**Deterministic event/row IDs.** The original generator's final `events` `INSERT ... SELECT` had
no explicit `ORDER BY`, so the order in which rows were produced -- and therefore the order in
which the `events.id` `BIGSERIAL` default assigned ids -- was formally unspecified by Postgres,
even though it happened to be stable in practice for this query shape. Every generating
`INSERT ... SELECT` in `sql/10-generate.sql` now carries an explicit `ORDER BY` (see "Generated
data" above), so id assignment is deterministic by construction, not by accident of the current
query planner.

**Canonical checksum, extended.** One `md5` digest combining a per-table `md5` (in this fixed
order: `users`, `lobbies`, `lobby_members`, `user_roles`, `billing_accounts`,
`billing_subscriptions`, `events`), each computed from a fixed set of canonical columns
concatenated in id order:

| Table | Canonical columns (in order) |
|---|---|
| `users` | `id, username, email` |
| `lobbies` | `id, name, lobby_type, owner_id` |
| `lobby_members` | `lobby_id, user_id` |
| `user_roles` | `user_id, role name` |
| `billing_accounts` | `id, owner_user_id, type, status` |
| `billing_subscriptions` | `id, billing_account_id, plan_code, status, epoch(current_period_end)` |
| `events` | `id, lobby_id, owner_id, visibility, epoch(start_at), epoch(end_at)` |

`user_roles`, `billing_accounts` and `billing_subscriptions` are new in this revision. They were
added because they directly affect measured API behavior -- `EntitlementService`/
`EffectivePlanResolver` read exactly these rows to decide whether a lobby owner's plan permits the
lobby's 10-member size (see "Entitlements" above) -- so a regression that silently dropped or
weakened a role grant or subscription would otherwise be invisible to the checksum even though it
would break every write path this dataset's entitlement state is meant to keep legitimate.

`version`, `created_at`/`updated_at`, the legacy `shared` boolean mirror, `timezone`, `location`,
`title` and provider ids are intentionally excluded: they are either fixed constants (so including
them adds nothing) or incidental metadata, not part of the dataset's logical identity. This is the
"canonical columns and ordering" Task 02 asks the generator to document so a byte-for-byte
database dump comparison is never required.

## Reproducibility: actual result

Measured after this revision's fixes, across independent reset/regenerate cycles against a
freshly migrated database:

```
Run 1 (first generation after the fixes):  checksum = <see "Actual validation results" below>
Run 2 (reset + regenerate):                checksum = <same>   (MATCH)
```

The previous revision's checksum (`c928232c3702b10f38c54ada604095c6`) is **not** reused here: the
temporal-distribution fix, the new `billing_subscriptions` rows, and the extended checksum
coverage all intentionally change the logical dataset, so a different checksum is the correct,
expected outcome, not a regression. See "Actual validation results" for the exact new value
measured on this branch, and `scripts/validate.mjs` for how to reproduce the comparison yourself.
`scripts/validate.mjs` itself now refuses to report a silent pass when no reference manifest
exists to compare against -- it exits with a distinct, documented "UNVERIFIED" status instead
(exit code 2; see its own header comment) rather than implying reproducibility was checked when it
was not.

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
  same run; they are never committed. **`scripts/generate.mjs` now refuses to run at all** (before
  generating or writing any secret) if a fixture dataset already exists in the dedicated database,
  or if something is already answering healthily on the backend port -- see "Local environment
  isolation" below -- specifically so a repeat run can never overwrite the secrets a still-running
  backend was started with, or start a second, competing `bootRun` process.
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

To mint a token:

```js
import { mintAccessToken } from './scripts/lib/jwt.mjs';

const token = mintAccessToken({ userId: memberId, secretBase64: secrets.jwtSecret });
// or, to pin a non-default audience explicitly -- pass a plain string, never an array:
// mintAccessToken({ userId: memberId, secretBase64: secrets.jwtSecret, audience: 'lined-api' });
```

`audience` defaults to `'lined-api'` and `mintAccessToken` itself wraps whatever single string is
passed into the one-element `aud` list the real backend produces; passing an array here would
nest it (`[['lined-api']]`) and the real audience validator would reject the token. See
`scripts/lib/jwt.mjs`'s own doc comment and `scripts/lib/jwt.test.mjs`'s
`'wraps a single string audience into a one-element list, not a nested array'` test.

Access tokens are short-lived (`PT15M`, same as production) and are minted fresh, in memory,
whenever `scripts/verify-endpoints.mjs` runs. **Task 03 must do the same**: mint/renew tokens
before each run rather than persisting one, exactly as its own spec already requires ("Verify
validity for the entire run ... Never disable auth or commit tokens").

## Local environment isolation

* `docker-compose.yml` is a dedicated Compose project (`-p architecture-state-fitness`), a
  dedicated container (`lined-architecture-state-fitness-db`), a dedicated volume
  (`lined_architecture_state_fitness_data`), and a loopback-only port (`127.0.0.1:55432`),
  entirely separate from the product's own `postgres-lineddb` project
  (`backend/lined/src/main/resources/database/docker-compose.yml`, port 5432).
* The temporary host-side backend this harness starts (`./gradlew bootRun`, see "Why direct SQL"
  above) is now also explicitly bound to loopback (`SERVER_ADDRESS=127.0.0.1`), matching the
  database's own loopback-only port, rather than relying on Spring Boot's default of binding to
  all interfaces.
* `sql/40-reset.sql` refuses to run unless `current_database() = 'architecture_state_fitness'`,
  so it can never be pointed at a shared, development, staging or production database by
  accident, even if invoked manually against the wrong connection.
* `scripts/reset.mjs` additionally verifies, **at the Docker level**, that the container named
  `lined-architecture-state-fitness-db` actually carries this harness's own
  `com.docker.compose.project` label before any destructive statement (`sql/40-reset.sql`,
  `docker compose down -v`) runs against it -- not just that the name matches. A container name is
  not a strong identity guarantee by itself (a stale container from an unrelated run, or a name
  reused by a different compose project, could otherwise exist under the same name); see
  `assertManagedContainer` in `scripts/lib/db.mjs`.
* `scripts/generate.mjs` now checks, before touching anything, whether a fixture dataset already
  exists in the dedicated database (`hasExistingDataset`, a direct SQL check, no backend
  round trip) and whether something is already answering healthily on the backend port
  (`isHealthy`, a one-shot, non-polling check). Either condition aborts immediately, before any
  secret is (re)generated or any new `bootRun` process is spawned -- so a repeat `generate.mjs`
  invocation can never silently overwrite the secrets a still-running backend was started with,
  or leave two competing backend processes bound to the same port.
* The generator never runs against a non-empty `users` table (see "Generated data" above), so it
  cannot corrupt an existing dataset by silently mixing runs.

## Commands

```bash
node scripts/generate.mjs           # generate (idempotency-guarded; refuses to run twice,
                                     # and refuses to start if a dataset or a backend already
                                     # exists -- see "Local environment isolation")
node scripts/validate.mjs           # re-validate + recompute + compare checksum (exit 0 = MATCH,
                                     # 1 = MISMATCH, 2 = UNVERIFIED -- no reference manifest)
node scripts/verify-endpoints.mjs   # exercise both Task 03 GET endpoints + one privacy check
node scripts/reset.mjs              # truncate fixture tables (keeps container/volume/reference data)
node scripts/reset.mjs --full       # also docker compose down -v (dedicated container + volume)
node scripts/stop-backend.mjs       # stop the temporary host-side backend this harness started
```

## Actual validation results

See the PR description for this revision's exact measured numbers (generation/validation timing,
the new canonical checksum, reproducibility across independent cycles, and the live
`verify-endpoints.mjs` output for sampled lobbies) -- they are recorded there rather than
duplicated here to avoid two sources of truth for the same measurement; this file documents the
algorithm and invariants, the PR description documents one point-in-time run's actual results.

## Known limitations

* **Membership is a clean partition, not overlapping group membership.** Each fixture user
  belongs to exactly one lobby. This satisfies every explicit Task 02 requirement but is a
  simplification relative to the product, where a real user can belong to several lobbies. If a
  later task needs cross-lobby membership as an experimental variable, this generator would need
  a different (non-partitioned) membership scheme -- out of scope here per Task 02's "Do not
  introduce other workload sizes or datasets as additional experimental factors."
* **Entitlements are provisioned only to the extent the fixture's own lobby sizes require.** Every
  owner gets exactly one `PRO` subscription; no fixture account exercises `PAST_DUE`/grace-period,
  `CANCELED`, scheduled-downgrade, or multi-subscription-history behavior. If a later task needs
  those states as experimental variables, this generator would need an explicit extension -- out
  of scope here.
* **First duration ranges were wrong and were caught only by empirical measurement, not by
  inspection.** An earlier version used 30-120/20-80 minute durations (~31% busy per user), which
  the math suggested would be fine but which, once replicated against the real
  `FreeSlotCalculator` sweep, nearly saturated the week once 10 members' busy time was merged
  (near-zero free slots for some lobbies). The current 15-45/10-30 minute ranges (~12% busy per
  user) were chosen after, and verified by, that replication -- see "Event density" above.
* **A second, independent correctness bug (temporal distribution) was found only by review, not
  by the original empirical measurement above.** The per-user event-timing formula concentrated
  all 25 pairs within roughly a 39-minute band (see "Temporal distribution"); the original
  free-slot/conflict measurement happened to still look "comfortably nonzero and realistic"
  because different users' narrow bands were scattered across the week by the formula's large
  `u_id` multiplier, which masked the per-user concentration at the aggregate lobby level. This is
  recorded here as a limitation of the original analysis (checking an aggregate outcome is not a
  substitute for checking the structural property the spec actually asks for), not of the fix
  delivered in this revision, which adds a direct structural check for it in
  `sql/20-validate.sql`.
* **`sql/20-validate.sql` was observed to take minutes, not sub-second, immediately after a bulk
  load with no `ANALYZE`** (stale planner statistics on a freshly loaded 500,000-row table caused
  a nested-loop plan for an otherwise-trivial `NOT EXISTS` check). Fixed by adding an explicit
  `ANALYZE` at the end of `sql/10-generate.sql` rather than relying on autovacuum's timing.
  Documented here because it is exactly the kind of regression a later edit to the generator could
  silently reintroduce by skipping the `ANALYZE`.
* **Gradle 8.14 cannot run on a JDK newer than it supports.** This machine's default `JAVA_HOME`
  was a JDK 26 install, under which `./gradlew` fails immediately with "Unsupported class file
  major version 70." `scripts/lib/backend.mjs` works around this with a best-effort
  `/usr/libexec/java_home -v 21` lookup (macOS-only, matching this experiment's fixed host per
  Task 03 §"Local environment": a MacBook Pro M1 Pro). On a non-macOS host, or one with no JDK 21
  installed, set `JAVA_HOME` to a JDK 21 install yourself before running `scripts/generate.mjs`.
* **No automated test exercises the SQL generator itself** (only `scripts/lib/jwt.mjs` has
  `node:test` unit tests). The generator is re-validated by `sql/20-validate.sql` on every run and
  cross-checked against `scripts/verify-endpoints.mjs`'s live endpoint calls, but there is no CI
  job that runs `scripts/generate.mjs` end to end (it needs Docker and a multi-minute Gradle boot,
  which is a poor fit for the existing `./gradlew check` quality-gate pipeline). This mirrors how
  `load-tests/k6/*` and `load-tests/runtime-scenarios/*` are already excluded from
  `./gradlew check`.
* **`generatorVersion` in the manifest is a working-tree git SHA, not a published release.**
  Task 02 asks for a "generator commit/version"; since this generator is typically run from an
  uncommitted or in-progress worktree state, the manifest records `<short-sha>-dirty` when the
  harness directory has uncommitted changes, which is accurate but not as strong a provenance
  guarantee as a tag on a merged commit would be.
* **`assertManagedContainer`'s label check assumes the container was created by `docker compose`
  with labels intact.** If a container were somehow created or relabeled by hand with the same
  name and a forged `com.docker.compose.project` label, this check would not catch it. This is
  considered acceptable for a local, single-developer-machine experiment harness; it is a
  meaningfully stronger guarantee than the name-only check it replaces, not a cryptographic one.

## Handoff to Task 03 / Task 04

* Fixed window: `2026-01-01T00:00:00Z` .. `2026-01-08T00:00:00Z` (`output/workload-manifest.json`'s
  `window`).
* Stable fixture identifiers: `output/workload-manifest.json`'s `workload` array (`lobbyId`,
  `ownerId`, `memberIds` for all 1,000 lobbies).
* Canonical checksum: `output/workload-manifest.json`'s `checksum`, reproducible via
  `scripts/validate.mjs` (exit 0 = MATCH; see "Commands" above for the other exit codes).
* Access tokens: mint with `scripts/lib/jwt.mjs`'s `mintAccessToken`, using the same
  `output/secrets.local.json` the backend under test was started with; re-mint before each run
  (`PT15M` TTL) rather than persisting one, per Task 03's own run protocol. Pass `audience` as a
  plain string if overriding the default -- see "Access tokens" above.
* Entitlements: every lobby owner already has a valid, `ACTIVE`, `PRO` `billing_subscriptions`
  row (through `2030-01-01`), so no additional entitlement setup is needed before exercising any
  endpoint that checks `EntitlementService`/`LimitEvaluator` against this dataset.
* Database: the dedicated `architecture_state_fitness` database inside the
  `lined-architecture-state-fitness-db` container (dedicated Compose project
  `architecture-state-fitness`, dedicated volume `lined_architecture_state_fitness_data`,
  loopback port `55432`). Task 03's four backend images should all be pointed at (copies of) this
  same database/volume so "restore the same fixture and verify the checksum" is possible between
  states, per Task 02 §"Implementation" point 6.
* **Safe handoff sequence** (avoids ever having two backends -- this harness's host-side one and
  Task 03's measured Docker one -- bound to the same database at once):
  1. `node scripts/generate.mjs` (provisions the dataset; leaves its own host-side backend running
     only so `verify-endpoints.mjs` can use it immediately afterward).
  2. `node scripts/verify-endpoints.mjs` (confirms both target endpoints and the privacy case
     against this harness's own backend).
  3. `node scripts/stop-backend.mjs` -- **stop this harness's temporary host-side backend before
     Task 03 starts its own measured backend.** The dataset itself lives in the dedicated
     Postgres container/volume, independent of which backend process is pointed at it, so nothing
     about the validated dataset is lost by stopping this one.
  4. Task 03 starts its own measured backend (one of the S0-S3 Docker images) against the same
     dedicated database/volume, and runs `scripts/validate.mjs` first if it wants to re-confirm
     the checksum before measuring.

## Task 03 — Controlled k6 load testing

Task 03 is implemented by `config/experiment.json`, `docker-compose.yml`, `k6/load.js`, and
`scripts/experiment.mjs`. It is a local macOS harness: the backend and PostgreSQL run in Docker;
k6 runs directly on the Mac host. No application source, migration, Task 01 snapshot, or Task 02
dataset definition is changed.

### Fixed inputs and reference fixture

The runner pins the Task 02 reference checksum to
`d2a0ff52936d7fd4189cce62968926fc`, recorded by [PR #172](https://github.com/Pan14ek/lined/pull/172).
The runner checks both the generated manifest and the live database checksum against that
reference before every run. A new generation that produces another checksum is rejected; update
the approved Task 02 reference explicitly only through a separately reviewed research decision.

The source commits, image tags, rates, resource limits, JVM options, thresholds, and run windows
are in `config/experiment.json`. `scripts/experiment.mjs build-images` uses `git archive` at each
manifest SHA and builds four `linux/arm64` images without checking out or editing those source
snapshots. It adds the source SHA as an OCI revision label, records each actual image ID in
`output/built-images.json`, and the runner rechecks that label before starting the image.

Compose caps both measured containers at 2 CPUs and 3 GiB. The database uses the dedicated Task 02
volume and is restarted before every run; fixture rows are retained and checksum-validated. The
backend is recreated for every run with the same Java 21 options, database settings, disabled mail
and rate-limit integrations, and JWT secrets as the fixture backend. Effective CPU and memory
limits are checked from Docker's container inspection data. Cumulative CPU counters come from the
Docker Engine one-shot container-stats API (`cpu_usage.total_usage`, nanoseconds), with exact
container IDs and timestamps stored at both boundaries.

### Setup and commands

Run from this directory. Requires Docker Desktop, Node.js, k6 on macOS, and a JDK 21 for the Task
02 generator.

```bash
node scripts/generate.mjs
node scripts/verify-endpoints.mjs
node scripts/stop-backend.mjs
node scripts/validate.mjs

node scripts/experiment.mjs build-images
node scripts/experiment.mjs smoke --all
node scripts/experiment.mjs calibrate
node scripts/experiment.mjs repeated --phase pilot
node scripts/experiment.mjs repeated --phase main
```

The first four commands provision and verify the Task 02 fixture and stop its temporary
host-side `bootRun` backend. The Task 03 runner refuses a missing or mismatched fixture and also
stops the helper before it starts the measured Docker backend. Its read-only endpoint probes and
JWT minting happen before warmup. JWTs use the existing local helper, are minted before each run,
and are removed from the ignored run directory after k6 exits.

`smoke --all` runs the same two endpoints at 1 aggregate RPS, with a 10-second warmup and a
20-second measurement, against S0–S3. It uses a 15-second request timeout and drain so the low-rate
probe can validate slow endpoints without changing the formal four-second timeout. It validates
successful Bearer-authenticated responses,
endpoint response structure, exact 50/50 attempt counts, effective resource limits, source/image
identity, and measurement-counter boundaries. All four states are attempted and summarized even
when one fails. Smoke manifests are labeled `SMOKE TEST ONLY`; they are not calibration, pilot, or
main results.

`calibrate` runs S0 only at 25, 50, 100, 200, and 400 aggregate RPS. It uses the approved
two-minute warmup and five-minute arrival window for every candidate. It selects the highest
tested candidate passing the fixed Task 03 thresholds, writes
`output/calibration/result.json`, and freezes the chosen rate and configuration hash in
`output/calibration/frozen-config.json`. If no rate passes, the result is retained with no frozen
rate; 400 RPS is reported as the highest tested passing rate when all candidates pass, never as a
maximum-capacity result. `--resume` is limited to an incomplete calibration under the same run
identity. A completed original result is immutable and cannot be rewritten with `--resume`. If the
configuration or protocol changes, or prior calibration evidence has a different identity, start
a new explicitly named amendment/version; the original result and its raw evidence stay intact.

`diagnose --rps 25` is an explicitly non-scientific S0 diagnostic. It uses the formal warmup,
measurement duration, endpoint mix, timeout, fixture, and container limits to reproduce the
failure while capturing PostgreSQL activity/wait events, representative `EXPLAIN (ANALYZE,
BUFFERS)` plans, and timestamp-bounded backend/PostgreSQL logs. Its manifest is marked
`diagnostic_only` and `scientific_measurement: false`; it is never considered a calibration
candidate.

The owner-approved Task 03 amendment A1 adds aggregate rates 1, 2, 5, 10, 15, and 20 RPS. Run it
with `calibrate --amendment A1`; it keeps the original five-rate
`output/calibration/result.json` unchanged and writes separate runs under
`output/runs/calibration-amendment-A1/` and a combined selection record at
`output/calibration/amendments/A1/result.json`. A1 retains the original 120-second warmup,
300-second measurement, 50/50 endpoint split, 4,000 ms request timeout, fixture, resource limits,
and every acceptance threshold. The amendment does not relax a criterion. See the linked
[S0 calibration failure analysis](../../docs/research/experiment/architecture-state-fitness/s0-calibration-failure-analysis.md)
for original evidence and diagnostic findings.

### Owner-approved calibration Amendment A2

A2 re-evaluates all five original and six A1 candidates using only their existing output artifacts.
It validates the original/A1 result hashes, fixture checksum, state commit, request sequence,
manifest, raw k6 request counts and P95s, CPU counters, container limits, and exact arrival schedule.
The evaluator does not launch Docker or k6 and does not repeat a measurement. It preserves each
historical candidate config hash and uses the current Task 03 frozen-config hash separately.

In a checkout with the original calibration artifacts in `output/`, run:

```sh
node scripts/reevaluate-calibration-a2.mjs --dry-run
node scripts/reevaluate-calibration-a2.mjs
node scripts/reevaluate-calibration-a2.mjs --verify-frozen
```

Use `--output-dir <artifact-output>` when the evidence bundle is elsewhere. The directory must
contain the original and A1 result files, the fixture manifest, and all candidate run directories
referenced by those results. If using artifacts from another worktree, copy those files and
referenced run directories without changing them; do not copy local secrets. The command refuses
to replace an existing A2 result or frozen configuration. `--dry-run` validates every candidate
without creating either file.

After merging the A2 PR, preserve the local `output/` evidence bundle and run:

```sh
node scripts/reevaluate-calibration-a2.mjs --verify-frozen --output-dir output
sha256sum output/calibration/amendments/A2/result.json
jq -r '.source_result_sha256' output/calibration/frozen-config.json
```

The verification command checks the result SHA-256, selected rate, fixture checksum, current Task
03 configuration hash, and the A2 provenance fields consumed by Task 04. It performs no workload
or measurement run. The original and A1 decisions remain `no_candidate_passed`; A2's 1 RPS
selection is a workload choice, not a maximum-capacity claim or a claim that S0 meets every fitness
bound. See the linked S0 analysis for the evidence and decision table.

Each endpoint scenario preallocates 1,024 VUs and caps at 1,024 VUs. This covers the 800
simultaneous requests per endpoint implied by the maximum 200-RPS endpoint rate and four-second
request timeout, with headroom to prevent arrival ticks from being lost while VUs are allocated.
The VU budget is part of the configuration hash. Resume reuses a valid run only when its full run
identity matches the current request: aggregate rate, configuration hash, architecture state and
source commit, image reference, fixture checksums, request-sequence hash, run kind, scheduled
duration, and measurement boundary policy. A mismatch creates a new attempt and preserves the
previous manifest and raw streams as evidence.

`repeated --phase pilot` schedules five independent S0 runs. `repeated --phase main` schedules five
blocks in the fixed order S0, S1, S2, S3, for twenty main runs. Both require a successful frozen
calibration. Use `--resume` after an interrupted or invalid attempt; completed valid runs are
skipped, while a new attempt is written to a new directory and cites the previous failure reason.
The orchestration stops at the first invalid/infrastructure-failed attempt and preserves all
earlier evidence. The original calibration and A1 remain historical no_candidate_passed outcomes. Amendment A2 approved and froze 1 aggregate RPS; Task 04 is implemented and reviewed. Five formal S0 pilot slots have been collected and validated, and their metric-change thresholds are frozen. See [06 — S0 pilot results](../../docs/research/experiment/architecture-state-fitness/06-pilot-results.md). Main measurements remain unstarted.

### Arrival model and timing policy

Each k6 phase has two independent `constant-arrival-rate` scenarios, one request per iteration:

* `GET /api/calendar/conflicts?lobbyId={id}&start={timestamp}&end={timestamp}`
* `GET /api/lobbies/{id}/free-slots?from={timestamp}&to={timestamp}`

For even aggregate RPS each endpoint receives half the rate per second. For odd aggregate RPS,
each scenario schedules the aggregate integer rate per two seconds, preserving the 50/50 mix. Each
scenario starts half an inter-arrival interval into the phase window and shortens its k6 duration by
the same amount. This places arrivals away from both boundaries while the combined offset and
duration remain exactly 120 or 300 seconds. Each scenario walks the same sorted 1,000-lobby owner
sequence from index zero in every phase and run; both operations use the fixed Task 02 UTC window.
Requests carry `endpoint` and `phase` tags.
Responses must be HTTP 200 and non-empty JSON arrays matching the endpoint DTO structure.
The k6 summary retains per-endpoint latency series through a 60-second tagged-series materializer;
this is above the fixed four-second request timeout and does not change the calibration gate of
1,000 ms.

Each formal run starts with a fresh backend and restarted PostgreSQL, followed by the same two-minute
warmup. The five-minute measurement starts after warmup. k6 stops new arrivals at the window end;
one-request iterations have a four-second timeout and a five-second maximum graceful drain. CPU
start counters are captured immediately before the measurement k6 process; end counters are taken
after it drains. The manifest records counter timestamps plus the actual first/last HTTP attempt
timestamps from raw k6 output, so Task 04 can apply the recorded in-flight policy. Warmup and
measurement each have separate k6 JSON summaries and raw point streams.

Attempted HTTP requests come from the Task 03 counter immediately before each `http.get`; completed
k6 iterations and dropped iterations remain separate fields. A request succeeds only if it returns
HTTP 200 and passes the endpoint structure check. 401/403/404 responses invalidate fixture/auth
evidence; unexpected response bodies and service errors remain measured failures. Dropped work is
preserved and prevents a calibration candidate from passing. It does not disappear from a later
state's evidence.

### Evidence and Task 04 contract

Each run is stored under `output/runs/{calibration|smoke|pilot|main}/{run-id}/` with a
`manifest.json`, deterministic token-free `request-sequence.json`, and separate `warmup/` and
`measurement/` k6 summary/raw JSON files. The manifest includes the Task 04 run identity fields,
state commit, actual image ID, fixture checksum, config and input-sequence hashes, target/observed
RPS, per-endpoint latency distributions and request counts, failures, dropped/completed iterations,
CPU counter values and timestamps, CPU deltas/utilization, VU statistics, generator process CPU
diagnostics, tool versions, validity, and failure classification. Values unavailable in a failed
run remain null with a reason; they are not replaced with zero.

Task 04 now reads these artifacts without modifying them. It preserves the k6 P95 convention,
reconciles raw and manifest counters, computes x1–x4, and measures x5 from the immutable S0–S3
source commits. When a run has zero successful requests, x3 is null with an explicit reason.
Task 04 also emits five-run summaries only when a state has five valid, comparable main runs; it
does not compute Task 05 fitness scores.

### Task 04 metrics collection

Run from this harness directory. Use an output directory separate from the Task 03 artifacts; the
collector creates a new `metrics-collection.json` and refuses to replace an existing file.

```bash
node scripts/metrics.mjs collect \
  --artifacts-dir /absolute/path/to/task03/output \
  --output-dir /absolute/path/to/new/task04-output
```

The explicit artifact path supports ignored Task 03 output in another Git worktree. For x5 only:

```bash
node scripts/metrics.mjs static --output-dir /absolute/path/to/new/task04-output
```

The JSON output includes the per-run table, raw evidence paths, phase summaries, original and A1
calibration decisions, S0–S3 static per-method results and main-state summaries. Calibration,
diagnostic and smoke records never enter main summaries. Main summaries contain medians of five
run-level values plus minimum, maximum and range; incomplete or noncomparable samples remain
explicitly incomplete.

The collector records the Checkstyle version, decision tokens, counting options, source commit and
SHA-256 for every analyzed source file. Its standalone Gradle project uses Checkstyle 10.20.0 and
does not alter product Checkstyle or SpotBugs gates. The test fixture checks method extraction and
excludes constructor/initializer complexity.

The current preserved Task 03 output includes five original-calibration runs, six A1 runs, and
five S0 pilot runs. The 2026-12-05 Task 04 collection validated all 16 records, including all five
pilot slots; no main runs exist. A2 approved 1 aggregate RPS. The original and A1
no_candidate_passed outcomes remain unchanged. Collection measured x5=16 in each state. Earlier
invalid evidence remains preserved with its reason. Task 04 does not start workload phases or change
the calibration decision.

Task 03 manifests include container resource limits/status and CPU utilization but do not include
memory usage samples or a SQL busy-retrieval query count. The output reports those as unavailable
instead of deriving or inventing values.

### Validation status and limitations

The runtime harness is intentionally local to the approved MacBook Pro M1 Pro / 10-core / 16-GB
host and Docker Desktop 10-CPU / 8,214,786,048-byte allocation. Formal calibration checks that
environment and both container limits before collecting results. If the host allocation differs,
smoke tests remain available, but formal calibration is rejected and no calibrated rate is frozen.
Calibration and scientific repeated-run results are written only to ignored `output/`; no generated
fixture, token, database dump, or raw load artifact belongs in git.
