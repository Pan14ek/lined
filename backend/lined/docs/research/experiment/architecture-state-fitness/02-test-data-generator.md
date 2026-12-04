# 02 — Deterministic test-data generator

Status: approved experimental design; implementation pending.

## Objective

Populate one reproducible synthetic scheduling dataset used by all four source snapshots and every comparison approach. Use a local, isolated experiment database. This is a fixture generator, not a product feature, production migration, or new research variable.

## Fixed dataset

| Entity / parameter | Value |
|---|---:|
| Users | 10,000 |
| Groups (lobbies) | 1,000 |
| Distinct users per group, including the owner | 10 |
| Events per user | 50 |
| Total events | 500,000 |
| Event period | Fixed seven-day UTC interval |

Use the existing load-test baseline's fixed period, 2026-01-01T00:00:00Z to 2026-01-08T00:00:00Z, if supported by current APIs; otherwise resolve an equivalent fixed seven-day interval during fixture implementation before calibration and record it in the manifest. Never generate relative-to-now time ranges. Use a documented fixed random seed, deterministic identifiers or stable lookup keys, and a deterministic event distribution, with both overlapping and nonoverlapping events and realistic gaps. Document the generation algorithm (including ownership, sharing/visibility, membership and event-time distributions); hold it fixed for all runs.

## Implementation

1. Put the new generator and run instructions in a separate experiment harness directory, e.g. `backend/lined/load-tests/architecture-state-fitness/`. Follow the existing database migration SDD, current Flyway schema, referential constraints, and feature documentation for authentication, users, lobbies, calendar and privacy.
2. Provision synthetic users, required roles/entitlements, lobbies, valid memberships, and events via a repeatable batched fixture process. Resolve current schema and authorization requirements from the pinned source before choosing SQL versus local fixture/API provisioning. Do not add fixture data to production migrations or weaken a constraint.
3. Validate exact counts, distinct membership per group including owner, event ownership, valid start/end times and required visibility associations. Exercise both target GET endpoints with an authenticated member of each chosen workload group; verify conflicts, free intervals and private-item semantics against representative known fixtures.
4. Build an input manifest mapping workload member IDs to group IDs and the fixed request window. Keep authentication material separate from committed data; prepare valid local test identities using the existing authentication contract. Keep actual test credentials, JWTs and DB passwords outside git and output artifacts.
5. Save a reproducible fixture snapshot or documented regeneration procedure, generator version, seed, exact time window, validated counts, and canonical logical-data checksum. A repeat invocation must reproduce the same logical data, not silently append rows. Do not compare physical database dumps byte-for-byte if nonsemantic generated metadata differs; document the canonical columns and ordering used for the checksum.
6. Use a dedicated Docker Compose project, dedicated database volume, loopback endpoints and synthetic credentials. Check target identity before destructive fixture reset, and never operate on shared, development, staging or production data.

Run all read-only load scenarios against the same validated dataset. If a new database instance is required, restore the same fixture and verify the checksum; do not regenerate different random data per state. Keep fixture setup, login/token provisioning and verification traffic outside measured windows.

## Deliverables and acceptance criteria

- A documented, local, noninteractive generator command and fixed configuration.
- The five dataset counts/parameters above are validated; the same seed and configuration produce the same canonical checksum and workload mapping.
- Both target API operations work with genuine authorized fixture users; fixture contents make both operations meaningful.
- Data and credentials cannot leak into production or git; generated bulk data and local raw results are ignored rather than checked in.
- Dataset manifest includes seed, window, counts, checksum, generator commit/version, database schema version and workload input mapping location.

## Handoff

Provide stable fixture identifiers, window and checksum to [03 — k6 scenarios](03-k6-load-scenarios.md) and [04 — metrics collection](04-metrics-collection.md). State snapshots follow [01](01-architecture-states.md). Do not introduce other workload sizes or datasets as additional experimental factors.
