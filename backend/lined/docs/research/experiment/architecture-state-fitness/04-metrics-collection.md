# 04 — Automated measurement and evidence collection

Status: implementation merged via Task 04 review PR #175. The 2026-12-05 S0 pilot collection validated all five slots; see [06 — S0 pilot results](06-pilot-results.md).

## Objective

Collect the same five architecture metrics from each state: two response-time metrics, successful-request resource cost, failed-request rate, and maximum method-level cyclomatic complexity. Use [03](03-k6-load-scenarios.md) for the fixed protocol. Keep observed values, provenance and diagnostics separate from fitness scores.

## Metric contract

| ID | Quality characteristic | Metric | Unit/direction |
|---|---|---|---|
| x1 | Performance efficiency | Conflict endpoint P95 response time | ms, lower is better |
| x2 | Performance efficiency | Free-slot endpoint P95 response time | ms, lower is better |
| x3 | Performance efficiency | Backend + DB CPU time per successful request | ms CPU/request, lower is better |
| x4 | Reliability | Failed request rate (both endpoints) | %, lower is better |
| x5 | Maintainability | Maximum method-level cyclomatic complexity in affected components | count, lower is better |

### Dynamic metrics (x1–x4)

- x1/x2: extract the 95th percentile of tagged k6 HTTP request duration separately for each operation during the measured phase. Use the same k6 timing definition and percentile calculation throughout. Include all observed measured HTTP attempts with available duration, including failed attempts; retain missing/timeout counts. Do not average endpoint P95s or use the warmup.
- x3: read cumulative CPU usage counters for the backend and PostgreSQL containers (Docker Engine stats cumulative CPU usage or equivalent documented cgroup counter). Convert to seconds and compute `1000 * (ΔCPU_backend_seconds + ΔCPU_db_seconds) / successful_request_count`. Use aligned counters and request counts for the measured window; record the exact boundary and in-flight request policy. This measures CPU time, not wall time or average CPU percentage. If no successful requests or counters are unavailable, the value is undefined, not zero. Verify container identity/counter monotonicity. For calibration mean utilization of each container is `ΔCPU_seconds / (allocated_cores * elapsed_seconds)`.
- x4: `100 * failed_attempts / attempted_requests`. A successful request must have expected HTTP status and pass the agreed response check; network failures, timeouts or unexpected responses from the system count as failures. Record authentication/fixture failures separately as invalid-run evidence, not as valid architecture degradation. Track unscheduled/dropped iterations separately; they were not HTTP attempts. Do not hide overload or treat dropped work as a successful request.
- Keep the CPU counters, counts and raw endpoint timings/summary, explicit units, and timestamps available for reproduction. Use one consistent policy for warmup, drain and in-flight requests across all versions, as specified in task 03.

### Static metric (x5)

Use [Checkstyle CyclomaticComplexity](https://checkstyle.org/checks/metrics/cyclomaticcomplexity.html) with an experiment-specific, measurement-only configuration (do not change product quality gates). Pin tool version and counting options. Analyze the fixed scope `EventConflictAnalyzer.java` and `EventServiceImpl.java`, including methods introduced within these classes. Restrict the task-01 treatment to these classes so scope is comparable. Collect actual complexity for every method, for example by configuring a separate reporting run to emit values at a deliberately low reporting threshold and parsing its output; validate the configuration and method selection against known test examples. Constructors/initializers are not methods for this metric. Take the maximum, not the count of violations or mean. Record per-method results and the scope for every source snapshot. Default Checkstyle maximum 10 is the agreed acceptance reference, not a necessary ISO limit. Check the deterministic result against each repeated state.

### Diagnostics (not additional fitness metrics)

Retain actual rate and mix, dropped iterations, VUs, per-container CPU utilization, memory, container health, SQL busy-retrieval query count and failure classification. They support validity and interpretation; they do not enter F. The Task 03 manifests currently record resource limits, container status/health fields and CPU utilization, but do not record memory usage samples or a SQL busy-retrieval query count. The collector emits explicit nulls and `not_recorded_by_task03` statuses for those unavailable observations.

## Output contract

Provide a machine-readable run table (CSV or JSON), using consistent fields:

- `run_id, run_slot, attempt, repeat_reason, retry_reason, phase, state, state_commit_sha, image_id, fixture_checksum, config_hash, target_rps, measurement_start_utc, measurement_end_utc`.
- `x1_ms, x2_ms, x3_cpu_ms_per_success, x4_error_pct, x5_complexity`.
- `attempted_requests, successful_requests, failed_requests, dropped_iterations, backend_cpu_delta_s, db_cpu_delta_s`, per-endpoint counts and observed arrival rate, diagnostics and paths to raw evidence.
- `validity, invalid_reason`, tool versions, run order and relevant environment metadata. Use explicit null/missing indicators rather than fabricated zeros; preserve invalid runs and any evidence of genuine overload.

The implementation writes `task04-metrics-collection-v1` JSON with `run_table`, phase summaries, original and discovered amendment decisions, frozen calibration provenance, pilot status, S0–S3 main-state summaries, per-method static results and source hashes. It reads raw Task 03 artifacts without modifying them. A k6 counter that emits no raw point is recorded as zero only when both Task 03 manifest count copies are exactly zero; the run row lists those counter names under `zero_count_counters_confirmed_by_manifest`.

Numeric fields are accepted only when their JSON values are finite numbers. Null, missing, text, empty, boolean, and non-finite values remain unavailable; metric nulls include a reason. Numeric zero remains a measured value.

Before a pilot or main run can qualify, independently reconcile the aggregate target rate, approved measurement duration, derived expected attempts per endpoint, raw request and HTTP duration counts, 50/50 endpoint mix, dropped iterations, and observed arrival rate. The Task 03 generator schedule flag is retained as diagnostic evidence but does not approve the schedule. Incomplete schedules are preserved in the run table and excluded from comparable samples. Full-schedule service failures and timeouts remain valid measured outcomes.

Pilot and main samples are grouped by Task 03's planned `run_slot`, not by manifest count. Preserve every attempt with its `run_slot`, `attempt`, `repeat_reason` and `retry_reason`. One valid attempt after a failed infrastructure attempt can complete its slot. Multiple valid attempts for one slot are reported as ambiguous and cannot be selected. Missing slots are listed. An invalid attempt containing failed requests, timeouts, or dropped arrivals remains visible and blocks a later retry from replacing that outcome in the sample.

The formal pilot/main gate reads `calibration/frozen-config.json`, following Task 03's contract. It validates the selected aggregate rate, referenced result and its SHA-256, fixture checksum, and the current Task 03 frozen configuration hash. The referenced result may be the original calibration or any explicitly named amendment; no amendment is assumed to be final. Pilot/main manifests must match the frozen rate and fixture and reproduce their current Task 03 run configuration hash. A selected rate in a result file alone is not approval.

Separate calibration, pilot and main records. The pilot sample consists of five valid S0 slots, and each main sample contains five valid comparable slots per state, or an explicit incomplete/noncomparable report. Preserve raw run-level data; for main-state summaries compute each dynamic metric's median of its five per-run values, not a P95 pooled across runs; static metric is the deterministic value. Retain min/max/range as descriptive variability. Do not use MAD or claim statistical significance. The pilot-derived thresholds and all score computations are in [05](05-fitness-evaluation.md).

### Reproduction

From `backend/lined/load-tests/architecture-state-fitness/`, collect a new output from the local Task 03 evidence:

```bash
node scripts/metrics.mjs collect \
  --artifacts-dir /absolute/path/to/task03/output \
  --output-dir /absolute/path/to/new/task04-output
```

The collector also runs static analysis for all four immutable source commits and writes `metrics-collection.json`. `--artifacts-dir` supports ignored evidence in a different worktree; `--output-dir` must be separate from the source evidence and existing output is never replaced. To collect only the static x5 report, run `node scripts/metrics.mjs static --output-dir /absolute/path/to/new/task04-output`.

Checkstyle 10.20.0 runs from an isolated measurement-only Gradle project. Its pinned decision tokens are recorded in the JSON output; the low `max=0` reporting threshold emits every method for extraction, and the collector excludes constructors and initializers before taking the maximum. The static test fixture validates baseline and decision increments.

The collector marks a pilot or main run valid only when the Task 03 manifest, raw counters, current configuration hash, approved state, fixture/request-sequence hashes, approved resource limits, container identities and CPU windows validate. It also requires a valid frozen calibration file and an exact target-rate/fixture match. Each CPU window must cover the recorded first/last HTTP attempts and satisfy Task 03's bounded-drain policy; exact per-container timestamps and cross-container skew remain in diagnostics. It does not select a calibration rate or start pilot/main runs.

Historical validation snapshot: the pre-A2 review fixture contained 43 manifests, 23 evidence-valid and 20 evidence-invalid. At that point the original calibration and A1 reported no passing candidate, no frozen configuration existed, and no pilot or main records existed. This describes the earlier fixture only. The current approved gate is A2 at 1 RPS. On 2026-12-05 the collector read 16 preserved calibration and pilot records, all evidence-valid, including five valid comparable S0 pilot slots and no main records. Results and frozen thresholds are recorded in [06](06-pilot-results.md). x5 remains 16 in each state; historical invalid records and reasons remain preserved.

## Acceptance criteria

- A repeatable command collects all five values, their raw evidence and provenance with explicit units and measurement scope.
- Correctness tests cover numeric null preservation and genuine zero, workload reconciliation, retry-slot aggregation, frozen calibration provenance, CPU unit conversion and zero denominator, percentage versus fraction, per-method complexity extraction, and missing/invalid records.
- Input manifests match the approved state, data and workload; failures are preserved rather than silently discarded.
- The resulting validated table can be consumed by [05](05-fitness-evaluation.md) without manual copying or invented values.
