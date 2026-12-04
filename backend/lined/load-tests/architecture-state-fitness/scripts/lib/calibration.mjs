/** Returns whether one S0 calibration run meets every approved Task 03 condition. */
export function calibrationCandidatePasses(candidate, thresholds) {
  const endpointP95 = candidate.endpoint_p95_ms ?? {};
  const containerCpu = candidate.container_cpu_utilization_pct ?? {};
  return Number.isFinite(endpointP95.conflicts)
    && endpointP95.conflicts <= thresholds.endpoint_p95_ms_max
    && Number.isFinite(endpointP95.free_slots)
    && endpointP95.free_slots <= thresholds.endpoint_p95_ms_max
    && Number.isFinite(candidate.failed_request_rate_pct)
    && candidate.failed_request_rate_pct <= thresholds.failed_request_rate_pct_max
    && Number.isFinite(containerCpu.backend)
    && containerCpu.backend <= thresholds.mean_container_cpu_utilization_pct_max
    && Number.isFinite(containerCpu.postgres)
    && containerCpu.postgres <= thresholds.mean_container_cpu_utilization_pct_max
    && candidate.dropped_iterations === thresholds.dropped_iterations_max
    && candidate.generator_schedule_sustained === true;
}

/** Selects the highest tested passing rate, or null when no candidate passes. */
export function selectCalibrationRate(candidates, thresholds) {
  const passing = candidates
    .filter((candidate) => calibrationCandidatePasses(candidate, thresholds))
    .sort((left, right) => right.target_rps - left.target_rps);
  return passing.length === 0 ? null : passing[0].target_rps;
}

/** Checks exact offered counts, endpoint balance, and absence of dropped arrivals. */
export function arrivalScheduleSustained(endpointCounts, expectedPerEndpoint, droppedIterations) {
  return Array.isArray(endpointCounts)
    && endpointCounts.length === 2
    && Number.isInteger(expectedPerEndpoint)
    && endpointCounts.every((count) => count === expectedPerEndpoint)
    && endpointCounts[0] === endpointCounts[1]
    && droppedIterations === 0;
}

/** Returns whether one endpoint reached its exact offered schedule. */
export function endpointArrivalCountSustained(actual, expected) {
  return Number.isInteger(actual) && Number.isInteger(expected) && actual === expected;
}

/** Blocks overwriting a completed result; configuration changes need a named amendment/version. */
export function assertCalibrationResultResumable(existingResult, resume) {
  if (existingResult?.complete) {
    throw new Error(
      'A completed calibration result is immutable; --resume cannot rewrite it. '
        + 'Use an explicitly identified amendment/version for changed configuration.',
    );
  }
  if (existingResult && !resume) {
    throw new Error('An incomplete calibration result exists. Use --resume to continue it.');
  }
}

/** Plans reuse only when every field in the expected run identity matches. */
export function nextAttemptPlan(latest, expectedIdentity = null) {
  if (!latest) {
    return { attempt: 1, previous: null };
  }
  const expectedFields = expectedIdentity && typeof expectedIdentity === 'object'
    ? Object.entries(expectedIdentity)
    : [];
  const mismatchedFields = expectedFields.length === 0
    ? ['expected_run_identity']
    : expectedFields
      .filter(([field, expected]) => JSON.stringify(latest[field]) !== JSON.stringify(expected))
      .map(([field]) => field);
  if (latest.validity === 'valid' && mismatchedFields.length === 0) {
    return { attempt: latest.attempt, previous: latest, skip: true };
  }
  const repeatReason = latest.validity !== 'valid'
    ? `${latest.validity}: ${latest.failure_reason ?? 'incomplete evidence'}`
    : `evidence_mismatch: ${mismatchedFields.join(', ')}`;
  return {
    attempt: latest.attempt + 1,
    previous: latest,
    repeatReason,
    mismatched_fields: mismatchedFields,
  };
}

/** Centers the first and last arrivals half an interval inside the full phase window. */
export function scenarioStartOffsetMs(aggregateRps) {
  const plan = scenarioArrivalPlan(aggregateRps);
  const periodMs = plan.time_unit === '2s' ? 2000 : 1000;
  return Math.ceil(periodMs / plan.rate_per_scenario / 2);
}

/** Returns a 50/50 per-endpoint arrival plan, including the approved odd-rate time unit. */
export function scenarioArrivalPlan(aggregateRps) {
  if (!Number.isInteger(aggregateRps) || aggregateRps < 1) {
    throw new Error('Aggregate request rate must be a positive integer.');
  }
  const oddRate = aggregateRps % 2 !== 0;
  const periodSeconds = oddRate ? 2 : 1;
  const ratePerScenario = oddRate ? aggregateRps : aggregateRps / 2;
  return {
    rate_per_scenario: ratePerScenario,
    time_unit: `${periodSeconds}s`,
    endpoint_rps: ratePerScenario / periodSeconds,
    aggregate_rps: (ratePerScenario * 2) / periodSeconds,
  };
}
