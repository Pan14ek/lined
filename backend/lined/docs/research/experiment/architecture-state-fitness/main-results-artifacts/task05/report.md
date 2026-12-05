# Task 05 fitness evaluation

**Evaluation status:** INCOMPLETE

## Input provenance

- Task 04 schema: task04-metrics-collection-v1
- Input file: repository-relative: backend/lined/docs/research/experiment/architecture-state-fitness/main-results-artifacts/task04/metrics-collection.json
- Input SHA-256: 50ccb699c54c45fd461bb8d0282560312ff16738ed43b7a14020713a80551518
- Fixture checksum: d2a0ff52936d7fd4189cce62968926fc
- Read-only input: true

## Evidence validity

- Task 04 original calibration decision: no_candidate_passed; selected rate: none.
- Task 04 amendments: calibration_amendment_a1=no_candidate_passed, rate=none; calibration_amendment_a2=highest_verified_passing_rate, rate=1.
- Reported pilot run IDs: pilot-S0-01-attempt-1, pilot-S0-02-attempt-1, pilot-S0-03-attempt-1, pilot-S0-04-attempt-1, pilot-S0-05-attempt-1; accepted IDs: pilot-S0-01-attempt-1, pilot-S0-02-attempt-1, pilot-S0-03-attempt-1, pilot-S0-04-attempt-1, pilot-S0-05-attempt-1; missing slots: none
- Saved pilot thresholds: complete; configuration SHA-256: f97af143c3a226b4ee0ace851d4edeb5512d0887fc97f645423d53887218b858; expected pre-main SHA-256: f97af143c3a226b4ee0ace851d4edeb5512d0887fc97f645423d53887218b858; digest match: true; frozen at: 2026-12-05T15:34:44.326Z; source Task 04 SHA-256: e913ac6429002f84759bf35e84fbe56eff17bc8a7eedbfb79b71634e32d9de73; pilot evidence SHA-256: 448bce503d45022374b00c08178d823d94ba247ede9f99dce52d48ebe03a4dc5

| Evidence | Status |
| --- | --- |
| Formal calibration | approved |
| Fixture identity | valid |
| Five-run S0 pilot | complete |
| Five-run main samples | incomplete |

Validation reasons: main_state_not_complete:S2, main_state_not_complete:S3, main_states_have_incomparable_protocol_identities, S2_x3_cpu_ms_per_success_selected_measurements_incomplete_or_invalid, S3_x3_cpu_ms_per_success_selected_measurements_incomplete_or_invalid

## Frozen model configuration

- Approved aggregate rate R: 1
- CPU bound b3: 3434.343434 CPU ms/request
- Formula: 3400 / (0.99 * R)
- ROC weights in x1–x5 order: 62/300, 62/300, 27/300, 137/300, 12/300.
- Epsilon is the selected five-run S0 pilot range for x1–x4; x5 epsilon is zero.

| Metric | Unit | Bound | Normalization | ROC weight | Pilot epsilon |
| --- | --- | --- | --- | --- | --- |
| x1 | ms | 1000 | [0, 2000] | 62/300 | 617.5258 |
| x2 | ms | 1000 | [0, 2000] | 62/300 | 2725.81935 |
| x3 | CPU ms/request | 3434.343434 | [0, 6868.686869] | 27/300 | 239.189701 |
| x4 | % | 1 | [0, 2] | 137/300 | 4.333333 |
| x5 | count | 10 | [1, 19] | 12/300 | 0 |

## State results

| State | Evidence | Admissibility | x1 ms | x2 ms | x3 CPU ms/request | x4 % | x5 | F ROC | F equal |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| S0 | complete | Inadmissible | 81.1421 | 1125.9345 | 1128.215217 | 0 | 16 | 0.827152 | 0.679775 |
| S1 | complete | Inadmissible | 81.3568 | 1123.09895 | 1124.3125 | 0 | 16 | 0.827474 | 0.68015 |
| S2 | incomplete | Inadmissible | 4002.4569 | 4002.439 | — | 100 | 16 | — | — |
| S3 | incomplete | Inadmissible | 4002.7286 | 4002.68175 | — | 100 | 16 | — | — |

| State | Task 04 status | Selected main run IDs | Missing slots | Unqualified slots | Ambiguous slots | Evidence reasons |
| --- | --- | --- | --- | --- | --- | --- |
| S0 | complete | main-S0-01-attempt-1, main-S0-02-attempt-1, main-S0-03-attempt-1, main-S0-04-attempt-1, main-S0-05-attempt-1 | none | none | none | none |
| S1 | complete | main-S1-01-attempt-1, main-S1-02-attempt-1, main-S1-03-attempt-1, main-S1-04-attempt-1, main-S1-05-attempt-1 | none | none | none | none |
| S2 | complete_runs_metric_evidence_incomplete | main-S2-01-attempt-1, main-S2-02-attempt-1, main-S2-03-attempt-1, main-S2-04-attempt-1, main-S2-05-attempt-1 | none | none | none | S2_x3_cpu_ms_per_success_selected_measurements_incomplete_or_invalid |
| S3 | complete_runs_metric_evidence_incomplete | main-S3-01-attempt-1, main-S3-02-attempt-1, main-S3-03-attempt-1, main-S3-04-attempt-1, main-S3-05-attempt-1 | none | none | none | S3_x3_cpu_ms_per_success_selected_measurements_incomplete_or_invalid |

Dynamic values are Task 04 five-run medians; x5 is deterministic static evidence. Min, max, and range are in state-metrics.csv. Fitness remains calculable when a constraint is violated, while incomplete required evidence leaves F null.

## Consecutive state transitions

| Transition | Comparison status | Proposed class | P | N | Delta F ROC | ROC direction | Delta F equal | Equal direction |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| — | not_applicable_no_previous_state | not_applicable_no_previous_state | — | — | — | — | — | — |
| S0 → S1 | comparable | Stable |  |  | 0.000322 | Improvement | 0.000376 | Improvement |
| S1 → S2 | comparable | partial_evidence |  | x1, x2, x4 | — | — | — | — |
| S2 → S3 | comparable | partial_evidence |  |  | — | — | — | — |

Transitions use only consecutive S0 → S1 → S2 → S3 states. S0 has no previous-state deltas. Missing states are not bridged.

## Evaluation approaches

| Approach | Available information |
| --- | --- |
| Threshold-only | Individual metric pass/fail; State admissibility |
| Aggregate-only | Generalized fitness F; Delta F; Direction by the sign of Delta F |
| Proposed method | Raw metric values; Individual signed deviations; Normalized metric fitness; Metric-by-metric changes; Violated constraints and state admissibility; P and N sets and transition classification; Generalized fitness F and Delta F |

The proposed method exposes information absent from threshold-only: Magnitude and normalized fitness of each metric; Changes in each metric between consecutive states; Which constraints were violated and by how much; P and N sets with a transition class independent of admissibility; Generalized fitness change.

It exposes information absent from aggregate-only: Individual metric values, deviations, and normalized fitness; Individual constraint pass/fail and violation magnitude; State admissibility independent of F; P and N sets and transition class independent of F.

Observed patterns from actual selected main evidence: aggregate_improvement_with_individual_constraint_violation (S0->S1).

No empirical advantage is inferred; observed patterns are listed only when actual selected main measurements support them.

## Equal-weight sensitivity

| State | Comparison status | F ROC | F equal | Delta ROC | Delta equal | Direction ROC | Direction equal | Different |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| S0 | not_applicable_no_previous_state | 0.827152 | 0.679775 | — | — | — | — | undetermined |
| S1 | complete | 0.827474 | 0.68015 | 0.000322 | 0.000376 | Improvement | Improvement | false |
| S2 | partial_evidence | — | — | — | — | — | — | undetermined |
| S3 | partial_evidence | — | — | — | — | — | — | undetermined |

Equal weights reuse the same measurements, bounds, normalization intervals, and pilot epsilon. No weights were optimized and no extra workload was run.

## Limitations

- Task 05 does not start workload runs or modify Task 04 source evidence.
- Only five selected valid planned S0 pilot slots and five selected valid planned main slots per state can support evaluation.
- Retries are retained as run-table evidence and never count as independent observations.
- Dynamic main values are medians of the five selected run-level measurements; min, max, and range are retained.
- A missing intermediate state is not skipped when constructing transitions.
- A partial known constraint violation remains visible, while incomplete evidence cannot establish full admissibility or a complete F.
- Synthetic test fixtures are not research results.

Automated tests use clearly labeled synthetic fixtures only. They verify the implementation and are not empirical research results.
