# S0 calibration failure analysis

**Date:** 2026-12-04  
**Scope:** Task 03 S0 calibration only. This analysis does not modify S0, its dataset, or the
approved calibration criteria.

## Finding

The original five-rate calibration produced valid, complete arrival schedules, but every HTTP
request failed. This is a measured unfavorable S0 service outcome rather than a k6 scheduling
failure: all runs completed the requested 50/50 arrival schedule with zero dropped iterations.
The separate diagnostic reproduction, execution plans, PostgreSQL activity samples, and
time-bounded logs attribute the failures to expensive S0 free-slots database work, PostgreSQL
CPU saturation, and consequent backend connection-pool exhaustion. These diagnostic artifacts
are not part of the scientific candidate set.

The calibration is not a pass at any original rate. No threshold or system condition was relaxed.

## Preserved formal calibration

The original result remains at the ignored local artifact
`backend/lined/load-tests/architecture-state-fitness/output/calibration/result.json`. Each
candidate manifest and both k6 raw streams remain under
`output/runs/calibration/`; no formal outcome was deleted or repeated to improve its value.

| Aggregate RPS | Attempt | Conflicts P95 (ms) | Free slots P95 (ms) | Failed requests | Backend CPU mean | PostgreSQL CPU mean | Dropped iterations | Validity |
|---:|---:|---:|---:|---:|---:|---:|---:|---|
| 25 | 2 | 4002.580 | 4002.505 | 100% | 2.92% | 100.01% | 0 | valid |
| 50 | 2 | 4001.151 | 4001.101 | 100% | 2.98% | 100.00% | 0 | valid |
| 100 | 2 | 4000.275 | 4000.493 | 100% | 3.14% | 100.01% | 0 | valid |
| 200 | 3 | 4000.047 | 4000.039 | 100% | 3.43% | 99.98% | 0 | valid |
| 400 | 1 | 3999.687 | 3999.688 | 100% | 5.12% | 100.00% | 0 | valid |

Per-endpoint HTTP status was `0` for the failed requests, so no HTTP response code was returned.
There were no 401/403/404 authentication or fixture failures. Error codes in the raw k6 streams
were `1050` (request timeout) and `1000` (connection closed/EOF). Counts are per endpoint:

| Aggregate RPS | Endpoint | Request timeout / 1050 | EOF / 1000 | Idle connection closed / 1000 |
|---:|---|---:|---:|---:|
| 25 | conflicts | 3,750 | 0 | 0 |
| 25 | free slots | 3,750 | 0 | 0 |
| 50 | conflicts | 4,728 | 2,771 | 1 |
| 50 | free slots | 4,646 | 2,854 | 0 |
| 100 | conflicts | 3,968 | 11,032 | 0 |
| 100 | free slots | 3,984 | 11,016 | 0 |
| 200 | conflicts | 3,414 | 26,586 | 0 |
| 200 | free slots | 3,404 | 26,594 | 2 |
| 400 | conflicts | 3,381 | 56,609 | 10 |
| 400 | free slots | 3,371 | 56,621 | 8 |

The fixed 4,000 ms timeout explains the endpoint P95 values near 4 seconds. Increasing EOF counts
at higher offered rates indicate connections ending before an HTTP response was received; the raw
streams do not show an HTTP status or application response body for these failures.

## Separating service overload from generator failure

The formal manifests show zero dropped iterations and exact per-endpoint scheduled request
counts at all five rates. The k6 process used at most 28.84% of the 10-core host's measured CPU
capacity; peak active VUs stayed below the allocated 2,048 combined slots. In the diagnostic
reproduction k6 averaged 6.77% process CPU, peaked at 148.9% of one core (14.89% of host
capacity), and used at most 102 VUs. The backend stayed well below its 85% CPU limit, while
PostgreSQL averaged approximately 100% of its two-core quota.
The backend and database containers were still running at measurement boundaries and were not
reported OOM-killed. Together, these observations rule against dropped k6 arrivals, host CPU
exhaustion, or a container crash as the explanation for the formal failure.

This is valid unfavorable service evidence under Task 03. It is not evidence that a request
succeeded; the successful-request count is zero. Therefore x3 (CPU milliseconds per successful
request) is undefined for these runs, not zero.

## Read-only source and database inspection

The immutable S0 source commit is `bd5b81a58b2203a06877208dd8a51326b707845e`. Its conflict route
loads overlapping events by lobby and time window. Its free-slots route calls
`findBusyForMemberIds`, which selects time-overlapping owner/shared events for the ten fixture
members. The fixture contains 500,000 events across a full-week query window. The database has
indexes on `(lobby_id, start_at, end_at)` and
`(lobby_id, visibility, owner_id, start_at, end_at)`, but no index beginning with the time columns
for a query that scans all lobbies. The diagnostic free-slots plan confirms that this route scans
and joins the broad weekly event set, making it the query-level source of database CPU pressure.

## Separate diagnostic reproduction

The `diagnose --rps 25` run is
`diagnostic-S0-rps-25-20261204T182207563Z-attempt-1`. It used the same S0 image, fixture, resource
limits, 120-second warmup, 300-second arrival window, 50/50 endpoint mix, 4,000 ms timeout, and
bounded drain. Its manifest reports `validity: valid`, `evidence_type: diagnostic_only`, and
`scientific_measurement: false`. It made 7,500 attempts, all failed with request timeout / error
1050 and HTTP status 0; it had zero successful requests and zero dropped iterations. Diagnostic
requests are not calibration candidates and cannot replace or invalidate the preserved formal
runs.

### Execution plans

Captured plans are in the diagnostic run directory as `query-plan-conflicts.json` and
`query-plan-free_slots.json`. They are `EXPLAIN (ANALYZE, BUFFERS, VERBOSE, FORMAT JSON)` reads
against the unchanged Task 02 fixture.

* Conflicts uses `idx_events_lobby` to read the lobby's 500 events and sorts those rows. The
  isolated execution took 0.494 ms and read 12 shared blocks.
* Free slots used a parallel sequential scan of `events` (two workers planned and launched),
  followed by hash joins with
  `lobby_members` and `lobbies`, then sort/unique work. The event scan matched about 400,000 rows
  across workers; the joins generated large intermediate row sets before reducing to 500 distinct
  events. The isolated execution took 559.673 ms and read 8,256 shared blocks (about 64.5 MiB).

The free-slots query compares ten member IDs against events from every lobby over the full-week
window; the existing time index begins with `lobby_id` and cannot directly bound a scan by time
alone. Repeating this query at 12.5 requests per second at 25 aggregate RPS can saturate the
two-core PostgreSQL quota.

### PostgreSQL activity and waits

The `postgres-activity.jsonl` file contains 233 one-second samples from 18:24:33Z through
18:29:41Z, with no capture errors. Across 2,302 sampled active-backend rows, 2,295 were the
`SELECT DISTINCT` free-slots query and seven were other event queries or transaction statements.
All ten backend connections were simultaneously active in the busiest samples. There were 2,291
active rows with no wait event, five `IPC/MessageQueueReceive`, three `IO/DataFileRead`, two
`IPC/BgWorkerShutdown`, and one `IPC/ParallelFinish`. This is consistent with database execution
spending most sampled time on CPU, with a small number of parallel-query and I/O waits; the null
wait event is interpreted together with the CPU counters and query plan, not by itself.

### Backend and PostgreSQL logs

The time-bounded backend log contains 3,492 lines (929,402 bytes), including 1,674 Hikari
connection-acquisition timeout errors. The messages report `total=10, active=10, idle=0`, with
up to 190 requests waiting and a 30-second connection-acquisition timeout. The k6 HTTP timeout is
4 seconds, so client requests expire while backend threads wait for database connections; the
pool then logs acquisition failures when queued calls exceed 30 seconds. These errors began during
warmup, before the measured arrival window.

The PostgreSQL log contains a routine checkpoint start and completion only (413 bytes). It has no
FATAL, PANIC, or server-shutdown message. The database container stayed running and was not
OOM-killed. These logs show neither a database crash nor explicit statement cancellation.

## Attribution and limitations

The formal evidence distinguishes the service outcome (S0 failed all requests under the approved
schedule) from measurement infrastructure failure. The generator sustained the exact schedule,
host CPU remained well below capacity, container identities stayed stable, and neither measured
container stopped or OOM-killed. The diagnostic plan, active query mix, CPU counters, and Hikari
logs identify service-side backpressure caused by the broad S0 free-slots query saturating
PostgreSQL, then exhausting the backend's ten-connection pool. Conflicts SQL is inexpensive in
isolation; those requests are delayed behind the saturated pool. This is S0 query overload under
the fixed resource limits, not k6 or host measurement-infrastructure failure. No application
behavior or architecture state was changed. Diagnostic probes do not alter S0 or the formal
calibration values.

## Approved protocol amendment A1

The research owner explicitly approved adding aggregate rates 1, 2, 5, 10, 15, and 20 RPS on
2026-12-04. A1 keeps the original acceptance thresholds, fixture checksum, resource limits,
warmup, measurement window, endpoint distribution, timeout, and drain policy. It supplements the
original result without editing it. Its separate combined result is written to
`output/calibration/amendments/A1/result.json`; its per-rate runs are stored under
`output/runs/calibration-amendment-A1/`. The original result file's SHA-256 before and after A1
was `de9029305054256b589b42057d04150c177cee8a71b9ae2c1e94248b78dfe90e`; A1 records the same
hash as its `original_result_sha256`.
The original `runCalibration()` path now rejects `--resume` for a completed result, and rejects
same-phase evidence whose run identity differs from the current configuration. A changed
configuration therefore needs a new, explicitly named amendment/version.

All six A1 candidates completed with exact offered request counts, zero dropped iterations, and
`validity: valid`. Validity means the measurements are complete and interpretable; it does not
mean that their service outcomes pass the calibration gates.

| Aggregate RPS | Attempts | Successes | Failed requests | Conflicts P95 (ms) | Free-slots P95 (ms) | Backend CPU | PostgreSQL CPU | Drops | Gate result |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| 1 | 300 | 300 | 0% | 108.6 | 1370.8 | 2.67% | 58.32% | 0 | Fail: free-slots P95 |
| 2 | 600 | 80 | 86.67% | 4002.1 | 4002.2 | 2.54% | 98.56% | 0 | Fail: P95, errors, CPU |
| 5 | 1500 | 2 | 99.87% | 4003.3 | 4003.3 | 3.67% | 99.98% | 0 | Fail: P95, errors, CPU |
| 10 | 3000 | 0 | 100% | 4003.8 | 4003.4 | 2.75% | 100.01% | 0 | Fail: P95, errors, CPU |
| 15 | 4500 | 0 | 100% | 4002.5 | 4002.3 | 2.78% | 100.00% | 0 | Fail: P95, errors, CPU |
| 20 | 6000 | 0 | 100% | 4003.4 | 4003.5 | 3.28% | 99.99% | 0 | Fail: P95, errors, CPU |

The combined A1 decision is `no_candidate_passed`, with `selected_aggregate_rps: null` and no
`frozen-config.json`. At 1 RPS the request failure, CPU, conflicts latency, and arrival criteria
passed, but free-slots P95 exceeded 1,000 ms. Every higher added rate failed multiple criteria.
For the 10, 15, and 20 RPS runs, successful request count is zero, so x3 is undefined rather than
zero. No pilot or main runs were started, and no system, dataset, resource, or threshold changes
were made.

A1 did not clear the calibration blocker. Task 04 review remains a prerequisite for any formal
pilot or main run.

## Approved protocol amendment A2 — 2026-12-05

The research owner explicitly approved A2 and the selection of 1 aggregate RPS on 2026-12-05.
This approval was recorded after the original and A1 calibration decisions and before any pilot or
main measurement. The protocol amendment changes workload selection only: endpoint P95 is still
measured and recorded, while its 1,000 ms limit remains unchanged in the architecture fitness
evaluation.

The original result hash is
`de9029305054256b589b42057d04150c177cee8a71b9ae2c1e94248b78dfe90e`. The A1 result hash is
`f4a68736ebe54834e9a4bb5e55fc09ac37b66510405ae54136937018a71742bb`. A1's recorded
`original_result_sha256` matches the original result hash. The A2 result records both source paths
and hashes and retains the run IDs, evidence references, and historical per-run config hashes.
Neither original result nor A1 was edited.

Historical config-hash differences were also reproduced from the corresponding Task 03 source
snapshots. All five original run-manifest hashes match the run-specific hash inputs at commit
`92baced`; all six A1 run-manifest hashes match the inputs at `34a7bd5`. The current frozen hash,
`be10a89b9ca3715d4413d768cde93c0b5c16013cf1336785535ab2a0005d3b0d`, matches the Task 03 frozen
hash inputs at `714c4fb`. These values differ by design: run-manifest hashes include the target
rate and run parameters such as request timeout and graceful drain, while the frozen config uses
Task 03's separate formal-calibration hash contract and the current harness source. Changes to
`experiment.json`, `experiment.mjs`, `calibration.mjs`, and `runner.mjs` between the historical
snapshots explain the original/A1 source-hash split. The A2 result preserves the hashes exactly as
recorded in each manifest.

### Revised workload-selection criteria

A candidate passes A2 only when its failed-request rate is at most 1%, mean CPU utilization of each
container is at most 85% of its allocation, no arrivals are dropped, the full 50/50 schedule is
sustained exactly, and all measurement evidence is valid and complete. Both endpoint P95 values
remain required evidence but no longer decide workload selection. The dataset, fixture checksum,
container limits, S0–S3 snapshots, request mix, warmup, measurement duration, timeout, drain, VU
limits, pilot/main counts, five fitness metrics, admissible bounds, and ROC weights remain fixed.

The distinction is deliberate: calibration chooses a workload that can be delivered and compared
reliably; fitness admissibility evaluates whether an architecture meets the quality bounds. An
initial architecture can be inadmissible and still serve as the baseline for a controlled
comparison. A2 does not make S0's observed quality violations disappear.

### Re-evaluation of all eleven historical rates

The read-only evaluator validated each result reference, state identity, fixture and request
sequence, raw request counts and endpoint percentiles, CPU counter arithmetic, resource limits,
and arrival schedule. It made no new measurements.

| Aggregate RPS | Attempts | Failed rate | Backend CPU | PostgreSQL CPU | Conflicts P95 (ms) | Free-slots P95 (ms) | A2 result |
|---:|---:|---:|---:|---:|---:|---:|---|
| 1 | 300 | 0% | 2.67% | 58.32% | 108.59 | 1,370.84 | Pass; selected |
| 2 | 600 | 86.67% | 2.54% | 98.56% | 4,002.10 | 4,002.19 | Fail: errors and PostgreSQL CPU |
| 5 | 1,500 | 99.87% | 3.67% | 99.98% | 4,003.34 | 4,003.32 | Fail: errors and PostgreSQL CPU |
| 10 | 3,000 | 100% | 2.75% | 100.01% | 4,003.75 | 4,003.44 | Fail: errors and PostgreSQL CPU |
| 15 | 4,500 | 100% | 2.78% | 100.00% | 4,002.53 | 4,002.32 | Fail: errors and PostgreSQL CPU |
| 20 | 6,000 | 100% | 3.28% | 99.99% | 4,003.39 | 4,003.49 | Fail: errors and PostgreSQL CPU |
| 25 | 7,500 | 100% | 2.92% | 100.01% | 4,002.58 | 4,002.51 | Fail: errors and PostgreSQL CPU |
| 50 | 15,000 | 100% | 2.98% | 100.00% | 4,001.15 | 4,001.10 | Fail: errors and PostgreSQL CPU |
| 100 | 30,000 | 100% | 3.14% | 100.01% | 4,000.28 | 4,000.49 | Fail: errors and PostgreSQL CPU |
| 200 | 60,000 | 100% | 3.43% | 99.98% | 4,000.05 | 4,000.04 | Fail: errors and PostgreSQL CPU |
| 400 | 120,000 | 100% | 5.12% | 100.00% | 3,999.69 | 3,999.69 | Fail: errors and PostgreSQL CPU |

The original result and A1 still report `no_candidate_passed` under their original criteria.
Under A1, the 1 RPS candidate passed error, CPU, and schedule gates but failed the old
free-slots P95 limit; every higher rate failed the error and CPU limits as well. Under A2, the
1 RPS candidate is the highest verified pass because its request failure rate, both CPU values,
drop count, and scheduled arrival counts satisfy the revised workload criteria. Its free-slots
P95 remains above 1,000 ms and therefore remains a fitness-bound violation. No claim is made that
1 RPS is maximum capacity or that S0 satisfies all fitness bounds.

The frozen configuration references the A2 result path and SHA-256, selected rate, unchanged
fixture checksum, and current Task 03 configuration hash. It was generated from the final A2
implementation and is accepted by the Task 03 frozen-config contract and the Task 04 A2 provenance
contract. The post-merge read-only verification command is documented in the load-test README.
Pilot and main measurements remain unstarted.
