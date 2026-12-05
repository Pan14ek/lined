# Main architecture-state experiment results

## Result status

All 20 planned main measurements completed in five fixed S0 → S1 → S2 → S3 blocks. Task 04 selected five valid, comparable slots for every state; no retries or invalid attempts were needed. S0/S1 served all requests, while S2/S3 timed out on all measured requests.

The measurement execution is complete; the generalized fitness evaluation is **incomplete** for S2/S3. Those five runs per state had no successful HTTP requests, so CPU time per successful request (x3) is undefined and their generalized fitness and full transition classifications remain null. No missing values are imputed. Their observed x1, x2, x4, and x5 results still reveal known violations: x1, x2, x4, and x5 exceed their bounds, while x3 is unassessed.

All four states are inadmissible under the frozen bounds. S0/S1 violate x2 and x5. S2/S3 have the known x1, x2, x4, and x5 violations despite their undefined x3.

For S2/S3, the x1/x2 medians near 4002 ms represent failed request durations at the configured 4000 ms timeout, including observed overhead. They are timeout observations, not successful-response latency measurements.

## Experimental protocol and environment

The branch was created from base commit 2f2666106c6a01845d71ab869f6fdb7dd4566071 on experiment/architecture-state-fitness. The measured window ran from 2026-12-05T16:59:38.634Z through 2026-12-05T19:28:33.842Z.

The frozen protocol used 1 aggregate RPS split evenly between calendar conflicts and free-slots requests; 120 seconds of warmup; 300 seconds of measured arrivals; 4000 ms request timeout; five-second graceful drain; and a fresh backend container plus PostgreSQL restart for each run. Backend and database limits were each two CPUs and 3 GiB. Fixture checksum was d2a0ff52936d7fd4189cce62968926fc.

The frozen Task 03 configuration digest was be10a89b9ca3715d4413d768cde93c0b5c16013cf1336785535ab2a0005d3b0d. The run-specific configuration hash was 6e8f9c8fc06a70d15d11f9372fa0ece6b9f8ebb3a212de6cfbe86a9a024f9b3c; the recomputed request-sequence hash was 9387f5a05f3cef111d763ea32c63324e39ce52576da3e1329538e8b67541cd3b. All 20 runs used those identities, target rate 1 RPS, a 300-second scheduled window, and the same fixture. Task 04 reported the same common protocol identity for S0–S3: yes.

The host was MacBookPro18,1 with Apple M1 Pro, 10 logical cores and 16 GiB RAM. Docker Desktop/Engine was 29.10.1 with 10 CPUs and 8,214,786,048 bytes allocated; Compose was 5.8.1, k6 was 2.0.0, Java was Temurin 21.0.13.1, and PostgreSQL was 16.16. No competing resource-intensive measurement workload was present during the sequential run.

The requested preflight Node suite passed before measurement: 91 tests, 0 failures. The frozen A2 check and fixture checksum validation passed. The committed pilot threshold digest matched the expected SHA-256 and remained unchanged. A hash-only pre/post audit of calibration and pilot artifacts produced no diff.

## Execution order and individual measurements

Each block used the fixed order S0, S1, S2, S3. Every planned slot has one attempt, so run order equals block order across all 20 measurements. Values below are the measured per-run x1–x4 values; x5 is the deterministic state metric shown in the aggregate section.

| Order | Block | Run ID | State | x1 conflict P95 (ms) | x2 free-slots P95 (ms) | x3 CPU ms/success | x4 failures (%) | Successful / attempted | Dropped | Validity |
|---:|---:|---|:---:|---:|---:|---:|---:|---:|---:|---|
| 1 | 1 | main-S0-01-attempt-1 | S0 | 160.257 | 1375.627 | 1207.657 | 0.000 | 300 / 300 | 0 | valid |
| 2 | 1 | main-S1-01-attempt-1 | S1 | 154.697 | 1428.146 | 1171.119 | 0.000 | 300 / 300 | 0 | valid |
| 3 | 1 | main-S2-01-attempt-1 | S2 | 4003.268 | 4004.057 | — | 100.000 | 0 / 300 | 0 | valid |
| 4 | 1 | main-S3-01-attempt-1 | S3 | 4003.364 | 4003.722 | — | 100.000 | 0 / 300 | 0 | valid |
| 5 | 2 | main-S0-02-attempt-1 | S0 | 65.396 | 1125.934 | 1124.783 | 0.000 | 300 / 300 | 0 | valid |
| 6 | 2 | main-S1-02-attempt-1 | S1 | 86.143 | 1134.795 | 1126.601 | 0.000 | 300 / 300 | 0 | valid |
| 7 | 2 | main-S2-02-attempt-1 | S2 | 4002.261 | 4002.439 | — | 100.000 | 0 / 300 | 0 | valid |
| 8 | 2 | main-S3-02-attempt-1 | S3 | 4002.729 | 4002.682 | — | 100.000 | 0 / 300 | 0 | valid |
| 9 | 3 | main-S0-03-attempt-1 | S0 | 79.831 | 1239.217 | 1193.357 | 0.000 | 300 / 300 | 0 | valid |
| 10 | 3 | main-S1-03-attempt-1 | S1 | 81.357 | 1123.099 | 1124.313 | 0.000 | 300 / 300 | 0 | valid |
| 11 | 3 | main-S2-03-attempt-1 | S2 | 4004.023 | 4003.628 | — | 100.000 | 0 / 300 | 0 | valid |
| 12 | 3 | main-S3-03-attempt-1 | S3 | 4003.546 | 4003.511 | — | 100.000 | 0 / 300 | 0 | valid |
| 13 | 4 | main-S0-04-attempt-1 | S0 | 81.142 | 1111.593 | 1128.215 | 0.000 | 300 / 300 | 0 | valid |
| 14 | 4 | main-S1-04-attempt-1 | S1 | 78.236 | 1089.567 | 1119.747 | 0.000 | 300 / 300 | 0 | valid |
| 15 | 4 | main-S2-04-attempt-1 | S2 | 4002.457 | 4002.003 | — | 100.000 | 0 / 300 | 0 | valid |
| 16 | 4 | main-S3-04-attempt-1 | S3 | 4002.084 | 4002.365 | — | 100.000 | 0 / 300 | 0 | valid |
| 17 | 5 | main-S0-05-attempt-1 | S0 | 84.613 | 1111.386 | 1123.655 | 0.000 | 300 / 300 | 0 | valid |
| 18 | 5 | main-S1-05-attempt-1 | S1 | 80.350 | 1082.947 | 1122.075 | 0.000 | 300 / 300 | 0 | valid |
| 19 | 5 | main-S2-05-attempt-1 | S2 | 4001.855 | 4001.964 | — | 100.000 | 0 / 300 | 0 | valid |
| 20 | 5 | main-S3-05-attempt-1 | S3 | 4002.321 | 4002.576 | — | 100.000 | 0 / 300 | 0 | valid |

All S2/S3 rows recorded 300 attempts, 0 successes, 300 failures, 0 dropped iterations, and 0 authentication/fixture failures. Their x3 values are intentionally blank because the denominator is successful HTTP requests. These were valid measured architecture outcomes under Task 03, not infrastructure-invalid attempts; no retry policy was triggered.

## Five-run aggregates

Dynamic values are the five-run medians. The table gives median, minimum, maximum, and range. x5 is deterministic static evidence from each architecture commit.

| State | Metric | Unit | Median | Minimum | Maximum | Range | Evidence status |
|:---:|---|---|---:|---:|---:|---:|---|
| S0 | Conflict P95 (x1) | ms | 81.142 | 65.396 | 160.257 | 94.861 | complete |
| S0 | Free-slots P95 (x2) | ms | 1125.934 | 1111.386 | 1375.627 | 264.241 | complete |
| S0 | CPU per success (x3) | CPU ms/request | 1128.215 | 1123.655 | 1207.657 | 84.002 | complete |
| S0 | Failed requests (x4) | % | 0.000 | 0.000 | 0.000 | 0.000 | complete |
| S0 | Cyclomatic complexity (x5) | count | 16.000 | 16.000 | 16.000 | 0.000 | deterministic_static_metric |
| S1 | Conflict P95 (x1) | ms | 81.357 | 78.236 | 154.697 | 76.461 | complete |
| S1 | Free-slots P95 (x2) | ms | 1123.099 | 1082.947 | 1428.146 | 345.200 | complete |
| S1 | CPU per success (x3) | CPU ms/request | 1124.313 | 1119.747 | 1171.119 | 51.371 | complete |
| S1 | Failed requests (x4) | % | 0.000 | 0.000 | 0.000 | 0.000 | complete |
| S1 | Cyclomatic complexity (x5) | count | 16.000 | 16.000 | 16.000 | 0.000 | deterministic_static_metric |
| S2 | Conflict P95 (x1) | ms | 4002.457 | 4001.855 | 4004.023 | 2.168 | complete |
| S2 | Free-slots P95 (x2) | ms | 4002.439 | 4001.964 | 4004.057 | 2.093 | complete |
| S2 | CPU per success (x3) | CPU ms/request | — | — | — | — | incomplete |
| S2 | Failed requests (x4) | % | 100.000 | 100.000 | 100.000 | 0.000 | complete |
| S2 | Cyclomatic complexity (x5) | count | 16.000 | 16.000 | 16.000 | 0.000 | deterministic_static_metric |
| S3 | Conflict P95 (x1) | ms | 4002.729 | 4002.084 | 4003.546 | 1.462 | complete |
| S3 | Free-slots P95 (x2) | ms | 4002.682 | 4002.365 | 4003.722 | 1.357 | complete |
| S3 | CPU per success (x3) | CPU ms/request | — | — | — | — | incomplete |
| S3 | Failed requests (x4) | % | 100.000 | 100.000 | 100.000 | 0.000 | complete |
| S3 | Cyclomatic complexity (x5) | count | 16.000 | 16.000 | 16.000 | 0.000 | deterministic_static_metric |

S0 and S1 each have five complete run-level measurements for x1–x4. S2 and S3 each have five valid, comparable run slots, but x3 has no value because all requests failed. x5 is 16 for every state, with range 0.

## CPU utilization diagnostic

Task 04 records each container's mean CPU utilization over its aligned CPU-counter interval, divided by its allocated two-core capacity. The interval includes the bounded request drain. The table reports the median and min–max of those five per-run utilization values; CPU utilization is a diagnostic and is not x3 or an additional fitness metric.

| State | Backend CPU utilization, median (min–max) | PostgreSQL CPU utilization, median (min–max) |
|:---:|---:|---:|
| S0 | 2.556% (2.486–3.291%) | 53.126% (53.018–56.422%) |
| S1 | 2.627% (2.593–3.287%) | 52.792% (52.748–54.312%) |
| S2 | 2.132% (1.925–3.279%) | 99.992% (99.983–100.011%) |
| S3 | 2.037% (2.008–2.611%) | 100.006% (99.995–100.027%) |

PostgreSQL was at approximately its two-core limit in every S2/S3 run, while backend CPU remained near 2%. S0/S1 use one group query to retrieve busy intervals; S2/S3 use a separate retrieval call per distinct lobby member. The saturation is associated with the per-member retrieval states and coincides with their all-timeout outcomes. Task 04 records `sql_busy_retrieval_query_count_status=not_recorded_by_task03` and has no query plans for these runs, so the experiment does not establish a SQL-level root cause or actual runtime query counts.

## Bounds, signed deviations, and individual fitness

All five metrics are lower-is-better with upper bounds. Signed deviation is bound minus observed value: positive means within the bound; negative means a violation. Normalized fitness is the frozen Min-Max score in the evaluator output.

| State | Metric | Bound | Median | Signed deviation | Violation magnitude | Normalized fitness | Constraint |
|:---:|---|---:|---:|---:|---:|---:|---|
| S0 | x1 | 1000.000 ms | 81.142 | +918.858 | 0.000 | 0.959429 | pass |
| S0 | x2 | 1000.000 ms | 1125.934 | -125.934 | 125.934 | 0.437033 | fail |
| S0 | x3 | 3434.343 CPU ms/request | 1128.215 | +2306.128 | 0.000 | 0.835745 | pass |
| S0 | x4 | 1.000 % | 0.000 | +1.000 | 0.000 | 1.000000 | pass |
| S0 | x5 | 10.000 count | 16.000 | -6.000 | 6.000 | 0.166667 | fail |
| S1 | x1 | 1000.000 ms | 81.357 | +918.643 | 0.000 | 0.959322 | pass |
| S1 | x2 | 1000.000 ms | 1123.099 | -123.099 | 123.099 | 0.438451 | fail |
| S1 | x3 | 3434.343 CPU ms/request | 1124.313 | +2310.031 | 0.000 | 0.836313 | pass |
| S1 | x4 | 1.000 % | 0.000 | +1.000 | 0.000 | 1.000000 | pass |
| S1 | x5 | 10.000 count | 16.000 | -6.000 | 6.000 | 0.166667 | fail |
| S2 | x1 | 1000.000 ms | 4002.457 | -3002.457 | 3002.457 | 0.000000 | fail |
| S2 | x2 | 1000.000 ms | 4002.439 | -3002.439 | 3002.439 | 0.000000 | fail |
| S2 | x3 | 3434.343 CPU ms/request | — | — | — | — | unassessed |
| S2 | x4 | 1.000 % | 100.000 | -99.000 | 99.000 | 0.000000 | fail |
| S2 | x5 | 10.000 count | 16.000 | -6.000 | 6.000 | 0.166667 | fail |
| S3 | x1 | 1000.000 ms | 4002.729 | -3002.729 | 3002.729 | 0.000000 | fail |
| S3 | x2 | 1000.000 ms | 4002.682 | -3002.682 | 3002.682 | 0.000000 | fail |
| S3 | x3 | 3434.343 CPU ms/request | — | — | — | — | unassessed |
| S3 | x4 | 1.000 % | 100.000 | -99.000 | 99.000 | 0.000000 | fail |
| S3 | x5 | 10.000 count | 16.000 | -6.000 | 6.000 | 0.166667 | fail |

| State | Task 04 evidence | Admissibility | Evidence complete | Known violations | ROC generalized fitness F | Equal-weight F |
|:---:|---|---|:---:|---|---:|---:|
| S0 | complete (5/5 slots) | Inadmissible | yes | x2, x5 | 0.827152 | 0.679775 |
| S1 | complete (5/5 slots) | Inadmissible | yes | x2, x5 | 0.827474 | 0.680150 |
| S2 | complete_runs_metric_evidence_incomplete (5/5 slots) | Inadmissible | no | x1, x2, x4, x5 | — | — |
| S3 | complete_runs_metric_evidence_incomplete (5/5 slots) | Inadmissible | no | x1, x2, x4, x5 | — | — |

The frozen model bounds, normalization intervals, ROC weights, and pilot-derived change thresholds were not recalculated:

| Metric | Bound | Normalization interval | ROC weight | Pilot change epsilon |
|---|---:|---:|---:|---:|
| x1 — Conflict detection P95 response time | 1000.000000 ms | [0.000, 2000.000] | 62/300 | 617.525800 ms |
| x2 — Free-slot calculation P95 response time | 1000.000000 ms | [0.000, 2000.000] | 62/300 | 2725.819350 ms |
| x3 — Backend and database CPU time per successful HTTP request | 3434.343434 CPU ms/request | [0.000, 6868.687] | 27/300 | 239.189701 CPU ms/request |
| x4 — Failed HTTP request rate | 1.000000 % | [0.000, 2.000] | 137/300 | 4.333333 percentage points |
| x5 — Maximum method-level cyclomatic complexity | 10.000000 count | [1.000, 19.000] | 12/300 | 0.000000 count |

S0 and S1 have complete F values: ROC F = 0.827152 and 0.827474; equal-weight F = 0.679775 and 0.680150. The changes are +0.000322 ROC and +0.000376 equal weight. S2/S3 F remains null because x3 is required and unavailable.

## Consecutive transitions

The delta vectors are ordered x1, x2, x3, x4, x5. P and N are the evaluator’s positive- and negative-change metric sets using the frozen pilot epsilons.

| Transition | Δ signed deviations (x1…x5) | Δ normalized fitness (x1…x5) | P | N | ΔF ROC / equal | Classification | Evidence status |
|---|---|---|---|---|---:|---|---|
| S0 → S1 | x1: -0.215; x2: +2.836; x3: +3.903; x4: 0.000; x5: 0.000 | x1: -0.000107; x2: +0.001418; x3: +0.000568; x4: 0.000000; x5: 0.000000 | none | none | 0.000322 / 0.000376 | Stable | complete |
| S1 → S2 | x1: -3921.100; x2: -2879.340; x3: —; x4: -100.000; x5: 0.000 | x1: -0.959322; x2: -0.438451; x3: —; x4: -1.000000; x5: 0.000000 | none | x1, x2, x4 | — / — | not assigned | partial_evidence |
| S2 → S3 | x1: -0.272; x2: -0.243; x3: —; x4: 0.000; x5: 0.000 | x1: 0.000000; x2: 0.000000; x3: —; x4: 0.000000; x5: 0.000000 | none | none | — / — | not assigned | partial_evidence |

S0 → S1 is comparable and classified Stable even though both aggregate fitness variants increase slightly. S1 → S2 has partial evidence: N = {x1, x2, x4}, while x3 is missing and ΔF/classification remain null. S2 → S3 is also partial; the small x1/x2 changes fall below their pilot epsilons, so P and N are empty, and x3 remains unavailable. No intermediate state was skipped.

## Evaluation approach comparison

| Approach | Result on these measurements | Information and limitation |
|---|---|---|
| Threshold-only | All states fail admissibility. S0/S1 fail x2 and x5; S2/S3 fail x1, x2, x4, and x5, with x3 unassessed. | Gives pass/fail and known violations, but not their normalized magnitude or state-to-state direction. |
| Generalized-fitness-only | ROC F and equal-weight F are available for S0/S1 only and both increase slightly from S0 to S1. F is null for S2/S3. | Gives one aggregate score and direction where complete; it does not show that S0/S1 remain inadmissible or identify the violated x2/x5 constraints. |
| Proposed combined method | Keeps per-metric values, deviations, normalized fitness, violations, admissibility, P/N sets, F, and adjacent transitions. S0 → S1 is Stable; later transitions are partial. | Preserves multiple views of the same evidence. Complete S2/S3 scoring is blocked by missing x3; no superiority claim follows from this sample. |

### Equal-weight sensitivity

Using the same observations, bounds, normalization intervals, and pilot epsilons, equal weights preserve the S0 → S1 aggregate direction: ΔF = +0.000376 versus +0.000322 under ROC weights. S2/S3 and their transitions remain unscored under both weightings because x3 is missing. No weights were optimized and no additional workload was run.

The pilot-based x2 epsilon is 2725.819350 ms, greater than the 1000 ms x2 admissible bound; x4 epsilon is 4.333333 percentage points, greater than its 1 percentage point bound. This makes moderate x2/x4 changes difficult to register in P/N sets. In the observed S2 → S3 transition, x1 changes by only about 0.272 ms and x2 by 0.243 ms, far below the respective epsilons. The thresholds therefore show low sensitivity to small changes in this sample, while the large S1 → S2 degradation does exceed them.

## Evidence validation and provenance

Task 04 read 36 records and found 0 evidence-invalid records: 5 original calibration records, 6 A1 calibration records, 5 pilot slots, and 20 main slots. No smoke runs were included. Calibration and pilot records did not enter main-state summaries. The main summaries report five observed slots, five valid comparable slots, no missing slots, no unqualified slots, no duplicate valid attempts, and no retries for each state. Static x5 provenance is valid and equals 16 in S0–S3.

After correcting the evaluator, Task 05 remains incomplete with reasons `main_state_not_complete:S2`, `main_state_not_complete:S3`, and the S2/S3 x3 incomplete-measurement reasons. It no longer reports `main_states_have_incomparable_protocol_identities`. The original gate treated any `main_*` validation reason as a protocol mismatch, so the metric-incomplete S2/S3 state status caused that false diagnostic. The revised gate evaluates cross-state identities separately while preserving each state's selected-row, protocol, slot, and sample-eligibility checks. All four Task 04 common protocol identity objects and the selected run protocol fields match. Missing x3 remains the substantive blocker for complete S2/S3 fitness.

The corrected evaluation was regenerated from the retained Task 04 input with SHA-256 `50ccb699c54c45fd461bb8d0282560312ff16738ed43b7a14020713a80551518`. The frozen pilot thresholds remain at SHA-256 `f97af143c3a226b4ee0ace851d4edeb5512d0887fc97f645423d53887218b858`. A structured comparison with the pre-fix evaluation found state metrics and scores, known violations, transitions, P/N sets, weight sensitivity, and approach comparisons unchanged; only the false protocol diagnostic was removed. The ignored local Task 03 main-evidence tree still contains 120 files and has aggregate SHA-256 `9736f3606eda58c88596f66efe11d39a405a47e9a39ff41e13ebe20250f4ff10`, calculated from sorted relative paths and each file's SHA-256.

Final review verification passed: `node --test scripts/lib/*.test.mjs` reported 93 tests passed and 0 failed. All ten published files passed `SHA256SUMS`, and every original-source hash in `ORIGINAL-SHA256SUMS` matched the retained Task 04/05 source files. The frozen thresholds, measurements, protocol hashes, workload, fitness bounds, normalization intervals, and weights remain unchanged.

The currently available Docker image IDs used consistently within the five runs per state were:

| State | Source commit | Image reference | Image ID used | Image ID in state-manifest.md |
|:---:|---|---|---|---|
| S0 | bd5b81a58b2203a06877208dd8a51326b707845e | lined-architecture-state:s0-bd5b81a | sha256:db1f4114f60241ab1bbfdcb3a99ca1b8813943a7b9863d1bc1a112aeecc8a2c2 | sha256:92370858507548e3c4801e90b9cdbfb8e02e282c536c9d69be53da7f71a4b6a9 |
| S1 | 8c98e9304820724fb76d2a995116aad1eae5ef70 | lined-architecture-state:s1-8c98e93 | sha256:e129ce2bff3a7f44592cab4e16df9cbdc8a41d483794605c0f88aa604f250ceb | sha256:582fb44fc408a32b3885d4a7ee54a646f64139203dc62a071b587e363c9c3c1a |
| S2 | cdb94011ececc0aa27c2bb971d054237a5e7423a | lined-architecture-state:s2-cdb9401 | sha256:872cd58c328b03c64d4e84616a0e1eaff5f287b499da0863aba1295cafa18a23 | sha256:8fd1fe502d1363af349090a8084dc816394546948a503ef589aa1ef8f4a4ca77 |
| S3 | 680e7c149166a70700421433c45531c53d2f7563 | lined-architecture-state:s3-680e7c1 | sha256:35fad3ae4d27f22f24e314c582e8901d9e1e9448f53066be1d195cd544e5684d | sha256:ba33cdea923a9ade47a7b06c0a73decb99cef51d1afbfff438af4299e1723681 |

The original image IDs remain recorded in `state-manifest.md`. Docker inspection found those four images still present locally but untagged and without an OCI revision label. Each measured image is the current state tag, carries the full source commit in `org.opencontainers.image.revision`, and has the same creation timestamp, all 11 root filesystem layer digests, and all non-label image configuration as its corresponding original image. The Task 03 runner's build command adds that revision label and uses the same state tag; this label changes the image configuration digest, which explains the different image IDs while the root filesystem remains identical. The run manifests bind all five runs per state to the measured image ID and the matching immutable Git commit.

This evidence links the measured images to the intended source snapshots. No separate Docker build log or signed build attestation/source-context digest was retained, so the revision label alone is not a cryptographic attestation of the build context. The exact old and measured image IDs are both preserved in the table above; no historical identifier was overwritten.

S0/S1 measured throughputs were 300/300 successful requests per run. S2/S3 produced 300/300 request failures per run at the configured 4-second timeout, with sustained arrivals and zero dropped iterations. The run manifests classify these as measured architecture outcomes. No valid unfavorable observation was discarded or retried.

## Figure

The following generated plot uses only measured main results; it does not include synthetic test fixtures.

![Measured main architecture-state results](main-results-artifacts/task05/main-measurements.svg)

## Reproduction and artifacts

The original measurement orchestration command was:

    node scripts/experiment.mjs repeated --phase main

To regenerate the summaries from the retained Task 03 output, run from backend/lined/load-tests/architecture-state-fitness:

    MAIN_TASK04=/absolute/path/to/new-task04-output
    FITNESS_OUTPUT=/absolute/path/to/new-task05-output
    node scripts/metrics.mjs collect --artifacts-dir "$PWD/output" --output-dir "$MAIN_TASK04"
    node scripts/fitness.mjs evaluate --metrics-file "$MAIN_TASK04/metrics-collection.json" --pilot-thresholds-file "$PWD/../../docs/research/experiment/architecture-state-fitness/pilot-thresholds.json" --pilot-thresholds-sha256 f97af143c3a226b4ee0ace851d4edeb5512d0887fc97f645423d53887218b858 --output-dir "$FITNESS_OUTPUT"

The Task 03 output/runs/main directory retains all original per-run manifests, raw k6 evidence, and logs locally; raw request-level files and local credentials are not committed. This report links the path-sanitized Task 04 input and Task 05 JSON, CSV, Markdown, and SVG exports under main-results-artifacts. Original generated-file hashes are listed in main-results-artifacts/ORIGINAL-SHA256SUMS; published sanitized-copy hashes are in main-results-artifacts/SHA256SUMS.

| Provenance artifact | SHA-256 |
|---|---|
| Task 03 frozen configuration | be10a89b9ca3715d4413d768cde93c0b5c16013cf1336785535ab2a0005d3b0d |
| Task 03 run-specific configuration | 6e8f9c8fc06a70d15d11f9372fa0ece6b9f8ebb3a212de6cfbe86a9a024f9b3c |
| Task 03 request sequence | 9387f5a05f3cef111d763ea32c63324e39ce52576da3e1329538e8b67541cd3b |
| A2 calibration result | d4d85c66b0335959ed634ea5ff10e599ce09a350adb83a4da2ae306d643d6c31 |
| Frozen pilot thresholds | f97af143c3a226b4ee0ace851d4edeb5512d0887fc97f645423d53887218b858 |
| Original Task 04 metrics input before path sanitization | 50ccb699c54c45fd461bb8d0282560312ff16738ed43b7a14020713a80551518 |

For all generated source and published-copy hashes, see [ORIGINAL-SHA256SUMS](main-results-artifacts/ORIGINAL-SHA256SUMS) and [SHA256SUMS](main-results-artifacts/SHA256SUMS). Key evaluation exports: [Task 04 metrics collection](main-results-artifacts/task04/metrics-collection.json), [Task 05 evaluation JSON](main-results-artifacts/task05/fitness-evaluation.json), [state metrics CSV](main-results-artifacts/task05/state-metrics.csv), [transition CSV](main-results-artifacts/task05/state-transitions.csv), [approach comparison CSV](main-results-artifacts/task05/approach-comparison.csv), [weight sensitivity CSV](main-results-artifacts/task05/weight-sensitivity.csv), and [evaluator report](main-results-artifacts/task05/report.md).

## Interpretation limits

This is five planned measurements per state on one host under one fixed workload. It does not establish statistical significance, generalizability to other hardware or workload rates, or empirical superiority of an evaluation method. The 20-run execution completed, but the full model evaluation remains incomplete because S2/S3 have no successful-request denominator for x3. Their known x1/x2/x4/x5 constraint violations remain detectable. Their approximately 4002 ms x1/x2 values describe timeout durations at the 4000 ms request timeout, not successful-response latency. PostgreSQL saturation in S2/S3 is observed and associated with the changed per-member retrieval strategy; runtime query counts and query plans were not collected, so a SQL-level cause is unproven.

The report separates direct observations and generated evaluator outputs from interpretation. No architecture snapshot, workload, threshold, metric definition, admissible bound, normalization interval, or weight was changed.
