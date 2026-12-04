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

/** Reuses valid run evidence only when its configuration matches the requested one. */
export function nextAttemptPlan(latest, expectedConfigHash = null) {
  if (!latest) {
    return { attempt: 1, previous: null };
  }
  const configurationMatches = expectedConfigHash === null
    || latest.config_hash === expectedConfigHash;
  if (latest.validity === 'valid' && configurationMatches) {
    return { attempt: latest.attempt, previous: latest, skip: true };
  }
  const repeatReason = latest.validity !== 'valid'
    ? `${latest.validity}: ${latest.failure_reason ?? 'incomplete evidence'}`
    : `configuration_changed: prior valid evidence used config ${latest.config_hash}`;
  return {
    attempt: latest.attempt + 1,
    previous: latest,
    repeatReason,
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
