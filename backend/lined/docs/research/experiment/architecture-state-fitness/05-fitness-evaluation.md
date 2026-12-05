# 05 — Architecture-state fitness evaluation and comparison

Status: implemented in the isolated architecture-state fitness harness. The evaluator and tests are complete. The empirical study remains blocked because neither calibration selected an approved aggregate rate and there are no formal pilot or main measurements.

## Objective and scope

This evaluator consumes the Task 04 task04-metrics-collection-v1 JSON output and computes the approved fixed fitness model for S0–S3. It is advisory analysis, not an automated merge or rollback decision.

Implementation files are under backend/lined/load-tests/architecture-state-fitness/scripts/. The mathematical model is technology-independent and pure; Task 04 file reading, validation, output writing, CSV generation, and reporting are separate modules. No product business logic or immutable architecture snapshot was changed.

## Fixed metrics and model

For each state, x1–x4 are the median of exactly five selected valid main-run measurements. x5 is the deterministic maximum method-level cyclomatic complexity for the specified source scope. All five study metrics are lower-is-better. The pure model also supports lower-bound constraints, higher-is-better metrics, and caller-supplied nonnegative weights summing to one.

| ID | Metric | Unit | Constraint | Normalization interval | ROC weight |
|---|---|---|---:|---:|---:|
| x1 | Conflict detection P95 response time | ms | upper, 1000 | [0, 2000] | 62/300 |
| x2 | Free-slot calculation P95 response time | ms | upper, 1000 | [0, 2000] | 62/300 |
| x3 | Backend and database CPU time per successful HTTP request | CPU ms/request | upper, b3 | [0, 2*b3] | 27/300 |
| x4 | Failed HTTP request rate | percent | upper, 1 | [0, 2] | 137/300 |
| x5 | Maximum method-level cyclomatic complexity | count | upper, 10 | [1, 19] | 12/300 |

The evaluator derives b3 only from the approved calibration_decisions.formal_run_gate.selected_aggregate_rps value R:

    b3 = 3400 / (0.99 * R)

The numerator is the fixed four-core CPU budget at 85% utilization, expressed in CPU milliseconds per second. R is never inferred from a calibration result, smoke run, pilot run, or default. If the formal gate is not approved, b3 and its normalization interval are null.

Signed deviations are kept in original units:

- Upper bound: d[i,t] = b[i] - x[i,t].
- Lower bound: d[i,t] = x[i,t] - b[i].
- A negative deviation is a visible violation.

Normalization uses the approved fixed Min-Max intervals. Lower-is-better metrics use clip((U - x)/(U - L), 0, 1); higher-is-better metrics use clip((x - L)/(U - L), 0, 1). Clipping does not change raw values, deviations, or pass/fail status.

ROC positional weights use the approved ranking: x4 first, x1 and x2 tied at ranks 2–3, x3 fourth, and x5 fifth. Positional weights for tied metrics are averaged. The exact fractions in x1–x5 order are 62/300, 62/300, 27/300, 137/300, and 12/300. Generalized fitness is the direct weighted sum across all five metrics; no quality-characteristic intermediate scores are used. A complete score is calculated even when one or more admissible bounds are violated.

The equal-weight sensitivity run uses 1/5 per metric and the same measurements, bounds, normalization intervals, and epsilon values. It does not optimize weights or add workload runs.

## State and transition rules

A state is Admissible when all five signed deviations are nonnegative. It is Inadmissible when any known signed deviation is negative, even if other measurements are missing. If no violation is known but required evidence is incomplete, admissibility is undetermined; the evaluator never claims full admissibility from partial evidence.

S0 has no previous-state deltas. The only transitions are S0 → S1, S1 → S2, and S2 → S3. A missing state is never skipped. For each available transition, the evaluator retains delta_d and delta_f per metric and delta_F for both ROC and equal weights.

Each adjacent pair is checked independently. A pair must have matching Task 04 protocol identities and a verified saved pilot threshold configuration to produce comparative deltas, aggregate directions, sensitivity differences, or empirical patterns. An incompatible pair produces null comparative values. An incomplete third state does not invalidate a valid earlier pair; the overall experiment remains incomplete until all four states are complete. When a pair is comparable but only some metric values are available, those known per-metric deltas remain visible while aggregate deltas and transition classification remain unavailable.

Dynamic epsilons are the range of exactly five independent, selected valid S0 pilot runs for each x1–x4. The deterministic x5 epsilon is zero. The evaluator retains the reported and accepted pilot IDs, selected run slots, attempts, timing, and Task 04 provenance; it checks that pilot measurements precede main measurements when main evidence exists. It uses no MAD, standard deviation, main-run observations, or fallback threshold.

For delta_d > epsilon, the metric enters P. For delta_d < -epsilon, it enters N. Equality to either epsilon boundary is excluded. The transition is Improvement when P is nonempty and N is empty, Deterioration when P is empty and N is nonempty, Mixed Changes when both are nonempty, and Stable when both are empty. This classification does not depend on F or admissibility. Partial transitions retain known per-metric changes but have no classification.

## Three evaluation approaches

All approaches use the same validated main observations.

| Approach | Output |
|---|---|
| Threshold-only | Per-metric pass/fail and state admissibility |
| Aggregate-only | F, delta_F, and Improvement/Deterioration/Stable by the sign of delta_F |
| Proposed method | Raw metrics, signed deviations, normalized metric fitness, violations, admissibility, per-metric changes, P/N, transition class, F and delta_F |

The proposed method exposes metric magnitude, normalized fitness, direction and size of per-metric changes, violations and their magnitude, and an epsilon-based transition class. Threshold-only does not show those magnitudes or changes. Aggregate-only does not show individual metrics, violations, admissibility, or P/N. The report lists observed patterns only when actual selected main measurements support them; it does not infer empirical advantage or generalizability from the method containing both baselines.

## Task 04 input contract and validation

The evaluator requires the exact Task 04 schema version and reads:

- calibration_decisions.formal_run_gate
- pilot_status
- run_table
- main_state_summaries
- static_metrics

It records the SHA-256 of the input bytes and never modifies the input. The fixture checksum must match Task 02. The formal run gate must be approved with a positive integer rate and no validation errors.

Selected evidence is resolved by run ID back to run_table. The evaluator requires five unique planned pilot slots for S0 and five unique planned main slots for each state. It checks phase, state, slot, attempt, validity, sample eligibility, immutable state commit SHA, image identity, fixture checksum, approved rate, configuration hash, current Task 03 configuration provenance, frozen-calibration match, request-sequence hash, workload schedule and Task 04 validation errors. Retry attempts remain evidence rows and never become independent observations. For invalid attempts, retry blocking follows Task 04's rule: non-authentication failures are `max(0, failed_requests - auth_or_fixture_failures)`; authentication/fixture-only failures do not block a later valid attempt. Duplicate valid attempts, preserved adverse attempts, missing slots, missing IDs, and unexpected selections prevent a complete sample.

For each selected run, available run-level values are checked against Task 04's metric sources: x1/x2 against endpoint P95 fields, x3 against CPU deltas and successful-request count, and x4 against failed/attempted requests as a percentage. A genuine zero remains numeric. Missing, null, text, Boolean, and non-finite values remain unavailable. x4 is expressed as numeric percent (for example, 1 means 1%), not as a fraction.

For each state, x1–x4 medians, minimums, maximums, and ranges are recomputed from five selected run-level values and reconciled against main_state_summaries. x5 is reconciled against the deterministic static result and its state commit. Cross-state protocol identities and selected run configuration, rate, fixture, and request sequence must be comparable. A mismatch is reported and cannot support a transition classification.

When evidence is incomplete, the evaluator emits nulls and reasons. A known individual violation remains visible, but incomplete evidence cannot establish full admissibility or a complete generalized fitness score. A missing observation or bound has null violation magnitude; zero is reserved for a known nonnegative deviation. The current implementation reports blocked when no approved frozen rate exists, incomplete when required evidence is absent or incomparable, and complete only when the saved pilot thresholds and all four main samples are valid and comparable.

## CLI and outputs

Run from backend/lined/load-tests/architecture-state-fitness/:

~~~bash
node scripts/fitness.mjs evaluate \
  --metrics-file /absolute/path/to/metrics-collection.json \
  --pilot-thresholds-file /absolute/path/to/pilot-thresholds.json \
  --pilot-thresholds-sha256 <digest-recorded-before-main> \
  --output-dir /absolute/path/to/new/fitness-output
~~~

All paths must be absolute. The saved threshold file is required for complete comparisons. The output directory must be separate from the Task 04 input directory and new or empty. Nonempty output is refused, and files are created exclusively so existing output is never replaced. The Task 04 input and threshold file remain read-only during evaluation.

### Freeze pilot thresholds before main measurements

After formal calibration is approved and exactly five valid S0 pilot slots have been collected, use the Task 04 collector on the pilot-only Task 03 artifacts. Before starting any main measurements, calculate and save the thresholds:

~~~bash
node scripts/metrics.mjs collect \
  --artifacts-dir /absolute/path/to/pilot-only-task03-output \
  --output-dir /absolute/path/to/new-pilot-task04-output

node scripts/fitness.mjs freeze-pilot \
  --metrics-file /absolute/path/to/new-pilot-task04-output/metrics-collection.json \
  --output-file /absolute/path/to/pilot-thresholds.json
~~~

`freeze-pilot` refuses evidence that already contains main runs. It writes an exclusive `task05-pilot-thresholds-v1` artifact containing the x1–x4 ranges (maximum minus minimum), x5 epsilon zero, selected pilot IDs/slots/attempts and measurements, calibration and fixture provenance, the source Task 04 SHA-256, a digest of the selected pilot evidence, and the UTC freeze time. Before starting main measurements, preserve the artifact and its printed configuration SHA-256 in a version-controlled experiment record and commit/push that record. This establishes which threshold bytes were frozen for the study; measurement timestamps alone do not prove a threshold configuration existed.

The final `evaluate` command requires the recorded digest through `--pilot-thresholds-sha256`. It hashes the saved artifact and checks that its bytes match this pre-main digest, then rechecks the schema, pilot evidence digest, selected IDs, provenance, exact threshold values, and that the saved freeze time precedes the first main measurement. The report records the actual and expected digests and whether they match. The digest match ties the final evaluation to the threshold bytes captured before main; timestamps are only an additional chronology check. The evaluator reuses saved thresholds only when every check passes. Missing or mismatched threshold evidence leaves dynamic epsilons and comparative outputs unavailable.

The command writes:

- fitness-configuration.json — frozen model, units, bounds, normalization, weights, pilot thresholds, selected run IDs, source provenance and validity.
- fitness-evaluation.json — input provenance, state measurements and summaries, deviations, normalized scores, admissibility, approach comparison, transitions, sensitivity and limitations.
- state-metrics.csv — state values, min/max/range, bounds, deviations, normalized fitness and individual pass/fail.
- state-transitions.csv — consecutive-state deltas, epsilon, P/N, classifications, ROC and equal-weight aggregate changes.
- approach-comparison.csv — threshold-only, aggregate-only and proposed outputs per state.
- weight-sensitivity.csv — ROC and equal-weight fitness, changes and aggregate directions.
- `pilot-thresholds.json` — produced separately by `freeze-pilot` before main measurements; it is an input to final evaluation, not an evaluation output.
- report.md — article-ready tables and evidence status.
- main-measurements.svg — emitted only when actual x1–x4 main medians are available for at least two states; each metric uses its own scale.

Reproduction and automated test command:

~~~bash
cd backend/lined/load-tests/architecture-state-fitness
node --test scripts/lib/*.test.mjs
~~~

The implementation uses the existing zero-dependency ESM harness conventions.

## Implementation and verification status

- The Task 05 mathematical model and Task 04 evaluator are implemented under the harness scripts/lib/ directory; the CLI is scripts/fitness.mjs.
- Automated tests cover both bound directions, both normalization directions, clipping and preserved deviations, tied ROC ranks and exact weights, weight validation, generalized fitness, invalid/missing values and numeric zero, percent units, pilot ranges, exact epsilon equality, all four transition classes, partial P/N retention, aggregate masking of a constraint violation, admissible deterioration, separate admissibility and transition classification, equal-weight direction sensitivity, missing/ambiguous slots, incomplete pilot/main evidence, incompatible adjacent states, independently valid adjacent pairs, missing intermediate states, missing calibration, summary reconciliation, static method/source integrity, authentication-only retry handling, saved threshold freezing and reuse, null violation magnitudes, and read-only input handling.
- The full existing harness test command passed: 81 tests, 0 failures, on Node v24.22.1.
- A read-only evaluation was run against the locally available Task 04 collection with SHA-256 3beb533328a82bb9aa168807ca1b69bb1b9685fb78d05f8b3cde3ae52c0590ad. The input hash was unchanged after evaluation.
- That Task 04 collection contains 43 run records (23 valid, 20 invalid), no pilot or main records, no approved frozen rate, and no_candidate_passed in both the original calibration and amendment A1. The formal run gate is closed.
- The static x5 value is 16 in each state. It is a known violation of the approved bound 10 (d = -6), so all four states are reported Inadmissible with incomplete admissibility evidence. No x1–x4 state medians, epsilon values, transition classifications, or generalized fitness scores are claimed. No empirical comparison or sensitivity conclusion is reported.
- Synthetic fixtures are used only by automated tests. Their outputs are not research results.

## Current blockers and limitations

The original calibration and amendment A1 both selected no passing candidate. There is no approved frozen aggregate request rate, so b3 cannot be calculated. There are no formal five-run S0 pilot slots and no five-run main slots per state. Do not select a rate, relax calibration criteria, freeze a fabricated configuration, or substitute calibration, smoke, or test data for pilot/main evidence. The evaluator does not start workloads or create missing observations.

The static x5 violation is available from Task 04 independently of the missing dynamic measurements. It makes the states known Inadmissible, but it does not provide enough evidence for F or a full state comparison. The tests establish implementation behavior only; they do not establish empirical superiority, statistical significance, or generalizability.
