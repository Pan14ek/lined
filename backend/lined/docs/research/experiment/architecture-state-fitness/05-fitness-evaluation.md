# 05 — Architecture-state fitness evaluation and comparison

Status: approved experimental design; implementation pending.

## Objective

Implement the paper's technology-independent model as a reproducible evaluator of measured architecture states. Compare the proposed method with threshold-only and aggregate-only evaluation on identical data from [04](04-metrics-collection.md). It is an advisory evaluation, not an automated merge/rollback decision.

## Fixed inputs

For metric i in state t let x[i,t] be the median of five valid main-run values (x5 is deterministic). All five experiment metrics are lower-is-better. The model itself also supports lower-bound constraints and higher-is-better metrics. Freeze configuration after S0 calibration, before pilot/main evaluation.

| Metric | Upper admissible bound b | Normalization lower L | Normalization upper U | ROC weight |
|---|---:|---:|---:|---:|
| x1 conflict P95 (ms) | 1000 | 0 | 2000 | 62/300 |
| x2 free-slot P95 (ms) | 1000 | 0 | 2000 | 62/300 |
| x3 CPU ms per successful request | b3 | 0 | 2*b3 | 27/300 |
| x4 error rate (%) | 1 | 0 | 2 | 137/300 |
| x5 max complexity | 10 | 1 | 19 | 12/300 |

Derive b3 from the fixed total allocated CPU capacity (4 cores), 85% utilization budget, calibrated arrival rate R, and 99% success target: `b3 = 1000 * 4 * 0.85 / (0.99 * R)`. This is an explicit resource-budget requirement, not an observed result. Use numeric percentages (1 means 1%, not 0.01). Fixed normalization intervals map each admissible boundary to 0.5; they are not estimated from later states.

Weights are inputs to the general model, nonnegative and summing to one. For this experiment use rank-order centroid (ROC) with n=5: rank r has weight `(1/n) * sum(1/k for k=r..n)`. Failure rate is rank 1, both latency metrics share ranks 2–3 (average their positional weights), CPU cost rank 4 and complexity rank 5. Preserve exact fractions until presentation. Rationale: reliable completion is the prerequisite for usable scheduling; both operations have equal response-time priority; resource cost and maintainability remain relevant. ISO/IEC 25010:2023 and ISO/IEC 25023:2016 support quality/measurement selection, and ISO/IEC 25030:2019 supports requirements-based selection; none prescribes these specific ranks or numerical weights. This is a documented experimental requirements choice, not an expert survey. For robustness, repeat evaluation with equal weights 1/5 on the same observations (no additional runs). ROC source: [Barron and Barrett (1996), Decision Quality Using Ranked Attribute Weights](https://doi.org/10.1287/mnsc.42.11.1515).

## Calculation

1. Signed distance to constraint: `d[i,t] = b[i] - x[i,t]` for an upper bound; `x[i,t] - b[i]` for a lower bound. A nonnegative value is admissible; negative values quantify violation in original units.
2. Normalize with fixed Min-Max intervals; `f[i,t] = clip((U[i]-x[i,t])/(U[i]-L[i]), 0, 1)` for lower-is-better and `clip((x[i,t]-L[i])/(U[i]-L[i]), 0, 1)` for higher-is-better. Clipping does not remove raw deviations or violations. Validate finite x, L < U, b within [L,U], consistent metric direction and valid weights.
3. `F[t] = sum(w[i] * f[i,t])`. No intermediate aggregation by quality characteristic; each fitness function participates directly.
4. For t >= 1, compute `Δd[i,t] = d[i,t]-d[i,t-1]`, `Δf[i,t] = f[i,t]-f[i,t-1]`, and `ΔF[t] = F[t]-F[t-1]`. Use chronological state indices, not run order. S0 has no previous state; deltas and transition class are not applicable.
5. Determine admissibility independently: `A[t] = 1` if all d[i,t] >= 0 (Admissible), otherwise 0 (Inadmissible). Evaluate everything even if a constraint fails.
6. From the five independent S0 pilot repetitions define `epsilon[i] = max(pilot_x[i])-min(pilot_x[i])` for i=1..4; epsilon[5]=0. This is a descriptive noise threshold in original units, not an inferential confidence interval. Freeze and report the values. Define P as indices for which Δd > epsilon, N as indices for which Δd < -epsilon; absolute changes equal to or below epsilon do not enter either set.
7. Classify the transition independently of admissibility or aggregate change:

| P | N | Class |
|---|---|---|
| Nonempty | Empty | Improvement |
| Empty | Nonempty | Deterioration |
| Nonempty | Nonempty | Mixed Changes |
| Empty | Empty | Stable |

## Same-data comparison

| Approach | Output |
|---|---|
| Threshold-only | Individual pass/fail, state admissibility |
| Aggregate-only | F, ΔF, direction by its sign (improvement/deterioration/stable); no hard-constraint or metric-change classification |
| Proposed method | Each x, d, f and delta; violated constraints and A; P/N and transition class; F and ΔF |

Use identical measurements, thresholds, normalization and weights where applicable. The comparison asks whether the joint method supplies information that is absent from the two incomplete views: deterioration within allowed limits, individual violations despite aggregate improvement, mixed changes and their directions. Do not manufacture such cases in empirical data. If a pattern is not observed, explicitly report that; use clearly labeled synthetic unit-test cases only for verifying mathematical behavior. Note that the proposed method contains the two baselines by design; this does not by itself prove empirical superiority or generalizability.

## Outputs and tests

- Machine-readable configuration (R, bounds, normalization, ranks/weights, pilot epsilon, metric order, versions); input provenance and metric/run validation.
- State table with metric medians and ranges, d/f/F/A; chronological transition table with all deltas, P/N, class and baseline outputs; equal-weight sensitivity summary and article-ready tables/plots based only on measured data.
- Explicit missing/noncomparable status for incomplete or invalid evidence; never impute measurements or continue comparison across an unobserved intervening state. Preserve actual failures and explain generator limitations.
- Test exactly-on-boundary admissibility, normalization clipping and both directions, absent S0 deltas, tolerance equality, each transition class, aggregate masking, exact ROC tie weights, percentage units and missing data. Numeric rounding is for reporting, not for thresholds or classification.
- Do not select/change weights, bounds or threshold rules after inspecting main outcomes. No new fitness metrics, adaptive weights, optimization, autonomous correction, statistical significance claims or sensitivity experiments involving extra workload runs.

## Acceptance criteria

A repeatable evaluator reconstructs every result from the versioned input evidence and frozen configuration; it exposes individual and aggregate changes even for inadmissible states. The comparison and limitations are traceable to actual measurements, and the original research/fitness code remains unchanged.
