import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  aggregateRawK6Point,
  buildMainStateSummaries,
  calculateDynamicMetrics,
  collectMetrics,
  createRawEvidenceAccumulator,
  extractK6P95,
  parseRawK6Text,
  summarizePilotEvidence,
  summarizeFiveRunValues,
  validateRunEvidence,
  validateFrozenCalibration,
  sha256Text,
} from './metrics-collector.mjs';
import { computeConfigHash, PROTOCOL } from './task03-config.mjs';
import { scenarioArrivalPlan, scenarioStartOffsetMs } from './calibration.mjs';

const COUNTERS = [
  'request_attempts',
  'request_successes',
  'request_failures',
  'auth_or_fixture_failures',
  'response_structure_failures',
];
const BASE_TIME = '2026-12-05T10:00:00.000Z';
const END_TIME = '2026-12-05T10:05:00.000Z';
const FIXTURE_CHECKSUM = PROTOCOL.fixture_reference.checksum;
const STATE = PROTOCOL.architecture_states.S0;

function expectedConfigHash(targetRps = 1, runKind = 'formal') {
  const durations = runKind === 'smoke' ? {
    warmup_seconds: PROTOCOL.smoke.warmup_seconds,
    measurement_seconds: PROTOCOL.smoke.measurement_seconds,
    request_timeout_ms: PROTOCOL.smoke.request_timeout_ms,
    graceful_drain_seconds: PROTOCOL.smoke.graceful_drain_seconds,
  } : {
    warmup_seconds: PROTOCOL.run_protocol.warmup_seconds,
    measurement_seconds: PROTOCOL.run_protocol.measurement_seconds,
    request_timeout_ms: PROTOCOL.run_protocol.http_timeout_ms,
    graceful_drain_seconds: PROTOCOL.run_protocol.graceful_drain_seconds,
  };
  return computeConfigHash(targetRps, { run_kind: runKind, ...durations }).toString('hex');
}

function buildRawText(endpointConfigs, phase = 'measurement') {
  const lines = [];
  for (const [endpoint, config] of Object.entries(endpointConfigs)) {
    const tags = { endpoint, phase };
    for (const metric of COUNTERS) {
      const key = {
        request_attempts: 'attempts',
        request_successes: 'successes',
        request_failures: 'failures',
        auth_or_fixture_failures: 'authFailures',
        response_structure_failures: 'structureFailures',
      }[metric];
      for (let index = 0; index < config[key]; index += 1) {
        lines.push(JSON.stringify({
          type: 'Point',
          metric,
          data: { value: 1, time: BASE_TIME, tags },
        }));
      }
    }
    for (let index = 0; index < config.attempts; index += 1) {
      const failed = index >= config.successes;
      const timeout = failed && (config.timeoutCount ?? 0) > index - config.successes;
      const durationTags = {
        ...tags,
        status: timeout ? '0' : failed ? '500' : '200',
        error_code: timeout ? '1050' : failed ? '1000' : 'none',
        error: timeout ? 'request timeout' : failed ? 'service error' : '',
      };
      lines.push(JSON.stringify({
        type: 'Point',
        metric: 'endpoint_response_duration_ms',
        data: { value: config.durationMs ?? 4000.25, time: BASE_TIME, tags },
      }));
      lines.push(JSON.stringify({
        type: 'Point',
        metric: 'http_req_duration',
        data: { value: config.durationMs ?? 4000.25, time: BASE_TIME, tags: durationTags },
      }));
    }
  }
  return lines.join('\n');
}

function buildEndpointManifest(config, expectedAttempts, scheduledSeconds) {
  const p95 = config.p95;
  return {
    attempted_requests: config.attempts,
    successful_requests: config.successes,
    failed_requests: config.failures,
    auth_or_fixture_failures: config.authFailures,
    response_structure_failures: config.structureFailures,
    response_time_ms: {
      count: config.attempts,
      min: 1,
      avg: p95,
      median: p95,
      p95,
      p99: p95,
      max: p95,
    },
    observed_rps: config.attempts / scheduledSeconds,
    expected_attempts: expectedAttempts,
  };
}

const APPROVED_TEST_FREEZE = {
  approved: true,
  selected_aggregate_rps: 1,
  fixture_reference_checksum: FIXTURE_CHECKSUM,
  recorded_task03_config_hash: 'test-frozen-config-hash',
};

function syntheticRun({
  phase = 'main',
  successCount: configuredSuccessCount,
  failureCount: configuredFailureCount,
  attemptsPerEndpoint: configuredAttemptsPerEndpoint,
  droppedIterations = 0,
  timeoutCount = 0,
  state = 'S0',
  targetRps = 1,
  configHash = null,
  runSlot = null,
  attempt = 1,
  repeatReason = null,
  scheduleFlag = true,
} = {}) {
  const scheduledSeconds = phase === 'smoke' ? PROTOCOL.smoke.measurement_seconds : PROTOCOL.run_protocol.measurement_seconds;
  const expectedAttempts = targetRps * scheduledSeconds / 2;
  const explicitAttemptCounts = configuredSuccessCount !== undefined && configuredFailureCount !== undefined;
  const attemptsPerEndpoint = configuredAttemptsPerEndpoint
    ?? (explicitAttemptCounts ? configuredSuccessCount + configuredFailureCount : expectedAttempts);
  const failureCount = configuredFailureCount ?? Math.floor(attemptsPerEndpoint * 0.3);
  const successCount = configuredSuccessCount ?? attemptsPerEndpoint - failureCount;
  const ratePlan = scenarioArrivalPlan(targetRps);
  const startOffsetMs = scenarioStartOffsetMs(targetRps);
  const endpointConfig = {
    conflicts: {
      attempts: attemptsPerEndpoint,
      successes: successCount,
      failures: failureCount,
      authFailures: 0,
      structureFailures: failureCount,
      timeoutCount,
      durationMs: timeoutCount > 0 ? 4002.5 : 80,
      p95: timeoutCount > 0 ? 4002.5 : 80,
    },
    free_slots: {
      attempts: attemptsPerEndpoint,
      successes: successCount,
      failures: failureCount,
      authFailures: 0,
      structureFailures: failureCount,
      timeoutCount,
      durationMs: timeoutCount > 0 ? 4001.5 : 60,
      p95: timeoutCount > 0 ? 4001.5 : 60,
    },
  };
  const totals = {
    attempted_requests: attemptsPerEndpoint * 2,
    successful_requests: successCount * 2,
    failed_requests: failureCount * 2,
    dropped_iterations: droppedIterations,
    completed_iterations: attemptsPerEndpoint * 2,
  };
  const backendId = 'backend-container-id';
  const databaseId = 'database-container-id';
  const backendImageId = 'sha256:backend';
  const databaseImageId = 'sha256:postgres';
  const backendCpu = {
    container_id: backendId,
    image_id: backendImageId,
    image_reference: STATE.image,
    allocated_cpu_cores: 2,
    start: { counter_ns: 1_000_000_000, read_at_utc: BASE_TIME },
    end: { counter_ns: 11_000_000_000, read_at_utc: END_TIME },
    delta_cpu_seconds: 10,
    elapsed_seconds: 300,
    mean_utilization_pct: 100 * 10 / (2 * 300),
  };
  const databaseCpu = {
    container_id: databaseId,
    image_id: databaseImageId,
    image_reference: 'postgres:16',
    allocated_cpu_cores: 2,
    start: { counter_ns: 2_000_000_000, read_at_utc: BASE_TIME },
    end: { counter_ns: 7_000_000_000, read_at_utc: END_TIME },
    delta_cpu_seconds: 5,
    elapsed_seconds: 300,
    mean_utilization_pct: 100 * 5 / (2 * 300),
  };
  const manifestEndpoints = Object.fromEntries(Object.entries(endpointConfig).map(([name, config]) => [
    name,
    buildEndpointManifest(config, expectedAttempts, scheduledSeconds),
  ]));
  const runKind = phase === 'smoke' ? 'smoke' : phase === 'diagnostic' ? 'diagnostic' : 'formal';
  const rawText = buildRawText(endpointConfig);
  const rawWithDropped = droppedIterations > 0
    ? `${rawText}\n${JSON.stringify({
      type: 'Point',
      metric: 'dropped_iterations',
      data: { value: droppedIterations, time: BASE_TIME, tags: { phase: 'measurement' } },
    })}`
    : rawText;
  const manifest = {
    run_id: `synthetic-${phase}-${state}`,
    run_slot: runSlot ?? (phase === 'pilot' ? 'pilot-S0-01' : phase === 'main' ? `main-${state}-01` : `${phase}-${state}-01`),
    attempt,
    repeat_reason: repeatReason,
    phase,
    run_kind: runKind,
    state,
    state_commit_sha: PROTOCOL.architecture_states[state].commit,
    backend_image_reference: PROTOCOL.architecture_states[state].image,
    backend_image_id: backendImageId,
    fixture_checksum: FIXTURE_CHECKSUM,
    fixture_reference_checksum: FIXTURE_CHECKSUM,
    config_hash: configHash ?? expectedConfigHash(targetRps, runKind),
    request_sequence_sha256: 'a'.repeat(64),
    target_rps: targetRps,
    observed_rps: (attemptsPerEndpoint * 2) / scheduledSeconds,
    arrival_rate_plan: {
      ...ratePlan,
      scenario_start_offset_ms: startOffsetMs,
      scenario_duration_seconds: scheduledSeconds - startOffsetMs / 1000,
    },
    scheduled_arrival_seconds: scheduledSeconds,
    measurement_start_utc: BASE_TIME,
    measurement_end_utc: END_TIME,
    endpoints: manifestEndpoints,
    ...totals,
    failed_request_rate_pct: attemptsPerEndpoint > 0 ? failureCount / attemptsPerEndpoint * 100 : null,
    backend_cpu_delta_s: 10,
    db_cpu_delta_s: 5,
    cpu_counter_boundaries: { backend: backendCpu, postgres: databaseCpu },
    backend_resources: {
      id: backendId,
      image_id: backendImageId,
      image_reference: PROTOCOL.architecture_states[state].image,
      cpu_limit_cores: 2,
      memory_limit_bytes: 3_221_225_472,
    },
    database_resources: {
      id: databaseId,
      image_id: databaseImageId,
      image_reference: 'postgres:16',
      cpu_limit_cores: 2,
      memory_limit_bytes: 3_221_225_472,
    },
    measurement_evidence: {
      endpoints: manifestEndpoints,
      ...totals,
      request_timeline: {
        conflicts: { count: endpointConfig.conflicts.attempts, first_utc: BASE_TIME, last_utc: END_TIME },
        free_slots: { count: endpointConfig.free_slots.attempts, first_utc: BASE_TIME, last_utc: END_TIME },
      },
    },
    boundary_validation: { within_expected_drain_bound: true },
    validity: 'valid',
    failure_classification: 'measured_architecture_outcome',
    failure_reason: null,
    run_order: 1,
    environment: {
      docker_desktop: { docker_engine: '29.10.1', cpu_cores: 10, memory_bytes: 8_214_786_048 },
      host: { model: 'MacBookPro18,1', chip: 'Apple M1 Pro', logical_cpu_cores: 10, physical_memory_bytes: 17_179_869_184 },
      tool_versions: { k6: 'k6 v2.0.0', backend_java: 'openjdk version "21.0.13.1"', postgres: 'PostgreSQL 16.16' },
    },
    generator_health: {
      schedule_sustained: scheduleFlag,
      expected_requests_per_endpoint: expectedAttempts,
      actual_requests_per_endpoint: { conflicts: attemptsPerEndpoint, free_slots: attemptsPerEndpoint },
      dropped_iterations: droppedIterations,
    },
  };
  return { manifest, rawText: rawWithDropped, endpointConfig, expectedAttempts, scheduledSeconds };
}

function summaryFromRun(synthetic) {
  const metrics = {};
  for (const [endpoint, config] of Object.entries(synthetic.endpointConfig)) {
    metrics[`endpoint_response_duration_ms{endpoint:${endpoint},phase:measurement}`] = {
      values: { 'p(95)': config.p95 },
    };
    metrics[`endpoint_response_duration_ms{endpoint:${endpoint},phase:warmup}`] = {
      values: { 'p(95)': 1 },
    };
  }
  return { metrics };
}

function validated(synthetic, staticComplexity = { S0: { state_commit_sha: STATE.commit, x5_complexity: 14 } }) {
  return validateRunEvidence({
    manifest: synthetic.manifest,
    rawEvidence: parseRawK6Text(synthetic.rawText),
    summary: summaryFromRun(synthetic),
    staticComplexityByState: staticComplexity,
    frozenCalibration: APPROVED_TEST_FREEZE,
  });
}

test('raw evidence filters endpoint and phase and retains failed timeout latency samples', () => {
  const evidence = createRawEvidenceAccumulator();
  const points = [
    { type: 'Metric', metric: 'request_attempts' },
    { type: 'Point', metric: 'request_attempts', data: { value: 1, tags: { endpoint: 'conflicts', phase: 'measurement' } } },
    { type: 'Point', metric: 'request_attempts', data: { value: 1, tags: { endpoint: 'conflicts', phase: 'warmup' } } },
    { type: 'Point', metric: 'endpoint_response_duration_ms', data: { value: 4002.5, tags: { endpoint: 'conflicts', phase: 'measurement' } } },
    { type: 'Point', metric: 'endpoint_response_duration_ms', data: { value: 800, tags: { endpoint: 'free_slots', phase: 'measurement' } } },
    { type: 'Point', metric: 'http_req_duration', data: { value: 4002.5, tags: { endpoint: 'conflicts', phase: 'measurement', status: '0', error_code: '1050', error: 'request timeout' } } },
  ];
  points.forEach((point) => aggregateRawK6Point(evidence, point, 'measurement'));
  assert.equal(evidence.endpoints.conflicts.counters.request_attempts.value, 1);
  assert.equal(evidence.endpoints.conflicts.latency_sample_count, 1);
  assert.equal(evidence.endpoints.conflicts.timeout_count, 1);
  assert.equal(evidence.endpoints.free_slots.latency_sample_count, 1);
  assert.equal(extractK6P95({ metrics: {
    endpoint_response_duration_ms: { values: { 'p(95)': 999 } },
    'endpoint_response_duration_ms{endpoint:conflicts,phase:warmup}': { values: { 'p(95)': 1 } },
    'endpoint_response_duration_ms{endpoint:conflicts,phase:measurement}': { values: { 'p(95)': 4002.5 } },
  } }, 'conflicts'), 4002.5);
  assert.equal(parseRawK6Text(`${JSON.stringify(points[3])}\nnot-json`).malformed_line_count, 1);
});

test('missing and nonnumeric P95 values stay unavailable while genuine zero remains numeric', () => {
  const values = [null, undefined, '', ' ', false, true, '0', '12.5', Number.NaN, Number.POSITIVE_INFINITY];
  for (const value of values) {
    assert.equal(extractK6P95({ metrics: {
      'endpoint_response_duration_ms{endpoint:conflicts,phase:measurement}': { values: { 'p(95)': value } },
    } }, 'conflicts'), null);
  }
  assert.equal(extractK6P95({ metrics: {
    'endpoint_response_duration_ms{endpoint:conflicts,phase:measurement}': { values: { 'p(95)': 0 } },
  } }, 'conflicts'), 0);

  const nullP95Run = syntheticRun();
  nullP95Run.endpointConfig.conflicts.p95 = null;
  nullP95Run.manifest.endpoints.conflicts.response_time_ms.p95 = null;
  const nullP95Row = validated(nullP95Run);
  assert.equal(nullP95Row.x1_ms, null);
  assert.equal(nullP95Row.metric_null_reasons.x1_ms, 'conflict_k6_p95_unavailable');
  assert.match(nullP95Row.invalid_reason, /conflicts_k6_p95_missing/);

  const zeroP95Run = syntheticRun();
  zeroP95Run.endpointConfig.conflicts.p95 = 0;
  zeroP95Run.manifest.endpoints.conflicts.response_time_ms.p95 = 0;
  const zeroP95Row = validated(zeroP95Run);
  assert.equal(zeroP95Row.x1_ms, 0);
  assert.equal(zeroP95Row.metric_null_reasons.x1_ms, undefined);
});

test('x3 converts cumulative CPU seconds to CPU milliseconds per successful request', () => {
  const metrics = calculateDynamicMetrics({
    endpoints: {
      conflicts: { p95_ms: 12, latency_sample_count: 1 },
      free_slots: { p95_ms: 18, latency_sample_count: 1 },
    },
    attempted: 100,
    successful: 100,
    failed: 0,
    backendCpuSeconds: 0.5,
    databaseCpuSeconds: 0.25,
  });
  assert.equal(metrics.x3_cpu_ms_per_success.value, 7.5);
});

test('zero successful requests return null x3 with an explicit reason', () => {
  const metrics = calculateDynamicMetrics({
    endpoints: {
      conflicts: { p95_ms: 4002.5, latency_sample_count: 10 },
      free_slots: { p95_ms: 4001.5, latency_sample_count: 10 },
    },
    attempted: 20,
    successful: 0,
    failed: 20,
    backendCpuSeconds: 10,
    databaseCpuSeconds: 25,
  });
  assert.equal(metrics.x3_cpu_ms_per_success.value, null);
  assert.equal(metrics.x3_cpu_ms_per_success.null_reason, 'successful_request_denominator_zero');
});

test('x4 is reported as a percentage, not a fraction', () => {
  const row = validated(syntheticRun());
  assert.equal(row.x4_error_pct, 30);
  assert.equal(row.x4_error_pct, 100 * row.failed_requests / row.attempted_requests);
});

test('genuine service overload remains a valid measured outcome with timeouts preserved', () => {
  const run = syntheticRun({ successCount: 0, failureCount: 150, timeoutCount: 150 });
  const row = validated(run);
  assert.equal(row.validity, 'valid');
  assert.equal(row.x1_ms, 4002.5);
  assert.equal(row.x2_ms, 4001.5);
  assert.equal(row.x3_cpu_ms_per_success, null);
  assert.equal(row.x4_error_pct, 100);
  assert.equal(row.diagnostics.timeout_count, 300);
  assert.equal(row.dropped_iterations, 0);
  assert.equal(row.diagnostics.task03_failure_classification, 'measured_architecture_outcome');
});

test('an incomplete schedule is rejected even when Task 03 flags it as sustained', () => {
  const run = syntheticRun({ attemptsPerEndpoint: 10, scheduleFlag: true });
  const row = validated(run);
  assert.equal(row.validity, 'invalid');
  assert.equal(row.main_sample_eligible, false);
  assert.equal(row.attempted_requests, 20);
  assert.equal(row.observed_arrival_rate_rps, 20 / 300);
  assert.equal(row.diagnostics.workload_validation.expected_attempts_per_endpoint, 150);
  assert.match(row.invalid_reason, /conflicts_actual_requests_do_not_match_approved_schedule/);
  assert.match(row.invalid_reason, /free_slots_actual_requests_do_not_match_approved_schedule/);
});

test('run table identity fields retain Task 03 slot, attempt and retry reason', () => {
  const run = syntheticRun({
    runSlot: 'main-S0-03',
    attempt: 2,
    repeatReason: 'measurement_infrastructure_failure: CPU stats unavailable',
  });
  const row = validated(run);
  assert.equal(row.run_slot, 'main-S0-03');
  assert.equal(row.attempt, 2);
  assert.equal(row.repeat_reason, 'measurement_infrastructure_failure: CPU stats unavailable');
  assert.equal(row.retry_reason, row.repeat_reason);
});

test('workload validation reconciles endpoint mix, dropped iterations and observed arrival rate', () => {
  const mixRun = syntheticRun();
  const mixEvidence = parseRawK6Text(mixRun.rawText);
  mixEvidence.endpoints.free_slots.counters.request_attempts.value -= 1;
  const mixRow = validateRunEvidence({
    manifest: mixRun.manifest,
    rawEvidence: mixEvidence,
    summary: summaryFromRun(mixRun),
    frozenCalibration: APPROVED_TEST_FREEZE,
  });
  assert.match(mixRow.invalid_reason, /endpoint_attempt_distribution_not_50_50/);

  const droppedRun = syntheticRun({ attemptsPerEndpoint: 149, droppedIterations: 1 });
  const droppedRow = validated(droppedRun);
  assert.equal(droppedRow.dropped_iterations, 1);
  assert.equal(droppedRow.diagnostics.workload_validation.dropped_iterations_evidence_status, 'raw_k6');
  assert.match(droppedRow.invalid_reason, /dropped_iterations_nonzero/);

  const arrivalRun = syntheticRun();
  arrivalRun.manifest.observed_rps = 0.5;
  const arrivalRow = validated(arrivalRun);
  assert.match(arrivalRow.invalid_reason, /observed_arrival_rate_missing_or_mismatched/);
});

test('missing raw counters invalidate evidence rather than becoming zero', () => {
  const run = syntheticRun();
  const raw = parseRawK6Text(run.rawText);
  raw.endpoints.conflicts.counters.request_successes.available = false;
  const row = validateRunEvidence({ manifest: run.manifest, rawEvidence: raw, summary: summaryFromRun(run) });
  assert.equal(row.validity, 'invalid');
  assert.match(row.invalid_reason, /conflicts_request_successes_counter_missing/);
});

test('raw and manifest counter mismatches are reported', () => {
  const run = syntheticRun();
  run.manifest.endpoints.conflicts.failed_requests += 1;
  const row = validated(run);
  assert.equal(row.validity, 'invalid');
  assert.match(row.invalid_reason, /conflicts_failed_requests_raw_manifest_count_mismatch/);
});

test('zero counters omitted by k6 require matching zero counts in both manifest views', () => {
  const run = syntheticRun();
  const row = validated(run);
  assert.equal(row.validity, 'valid');
  assert.deepEqual(row.per_endpoint.conflicts.zero_count_counters_confirmed_by_manifest, [
    'auth_or_fixture_failures',
  ]);
});

test('CPU counter identity and monotonic boundaries are validated', () => {
  const identityRun = syntheticRun();
  identityRun.manifest.backend_resources.id = 'replacement-container';
  const identityRow = validated(identityRun);
  assert.equal(identityRow.validity, 'invalid');
  assert.match(identityRow.invalid_reason, /backend_container_identity_mismatch/);

  const counterRun = syntheticRun();
  counterRun.manifest.cpu_counter_boundaries.postgres.end.counter_ns = 1_000_000_000;
  const counterRow = validated(counterRun);
  assert.equal(counterRow.validity, 'invalid');
  assert.match(counterRow.invalid_reason, /postgres_cpu_counter_decreased/);

  const boundaryRun = syntheticRun();
  boundaryRun.manifest.cpu_counter_boundaries.backend.start.read_at_utc = '2026-12-05T10:00:01.000Z';
  const boundaryRow = validated(boundaryRun);
  assert.equal(boundaryRow.validity, 'invalid');
  assert.match(boundaryRow.invalid_reason, /backend_cpu_window_starts_after_first_http_attempt/);

  const resourceRun = syntheticRun();
  resourceRun.manifest.database_resources.memory_limit_bytes = 1;
  const resourceRow = validated(resourceRun);
  assert.equal(resourceRow.validity, 'invalid');
  assert.match(resourceRow.invalid_reason, /database_memory_limit_missing_or_mismatched/);
});

test('request sequence evidence is verified against its manifest hash and approved window', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lined-task04-sequence-test-'));
  const sequence = [{ lobby_id: 12, user_id: 34 }];
  const document = {
    window: PROTOCOL.fixture_window,
    request_sequence: sequence,
    sha256: sha256Text(JSON.stringify({ window: PROTOCOL.fixture_window, workload: sequence })),
  };
  const manifestPath = path.join(directory, 'manifest.json');
  fs.writeFileSync(path.join(directory, 'request-sequence.json'), JSON.stringify(document));
  const run = syntheticRun();
  run.manifest.request_sequence_sha256 = document.sha256;
  const build = () => validateRunEvidence({
    manifest: run.manifest,
    rawEvidence: parseRawK6Text(run.rawText),
    summary: summaryFromRun(run),
    manifestPath,
    frozenCalibration: APPROVED_TEST_FREEZE,
  });

  try {
    const validRow = build();
    assert.equal(validRow.diagnostics.request_sequence_provenance.status, 'verified');
    assert.equal(validRow.validity, 'valid');

    document.request_sequence[0].user_id += 1;
    fs.writeFileSync(path.join(directory, 'request-sequence.json'), JSON.stringify(document));
    const invalidRow = build();
    assert.match(invalidRow.invalid_reason, /request_sequence_hash_mismatch/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('source-state and current configuration mismatches invalidate main evidence', () => {
  const sourceRun = syntheticRun();
  sourceRun.manifest.state_commit_sha = 'f'.repeat(40);
  const sourceRow = validated(sourceRun);
  assert.match(sourceRow.invalid_reason, /architecture_state_commit_mismatch/);

  const configRun = syntheticRun({ configHash: 'b'.repeat(64) });
  const configRow = validated(configRun);
  assert.match(configRow.invalid_reason, /main_config_hash_not_reproduced_from_current_task03_source/);
  assert.equal(configRow.diagnostics.configuration_provenance.status, 'recorded_historical_hash_not_reproduced');
});

test('pilot and main evidence require a valid frozen calibration config and exact rate match', () => {
  const unapprovedRun = syntheticRun();
  const unapprovedRow = validateRunEvidence({
    manifest: unapprovedRun.manifest,
    rawEvidence: parseRawK6Text(unapprovedRun.rawText),
    summary: summaryFromRun(unapprovedRun),
  });
  assert.match(unapprovedRow.invalid_reason, /main_frozen_calibration_missing_or_invalid/);
  assert.equal(unapprovedRow.main_sample_eligible, false);

  const wrongRateRun = syntheticRun();
  wrongRateRun.manifest.target_rps = 2;
  wrongRateRun.manifest.config_hash = expectedConfigHash(2);
  const wrongRateRow = validateRunEvidence({
    manifest: wrongRateRun.manifest,
    rawEvidence: parseRawK6Text(wrongRateRun.rawText),
    summary: summaryFromRun(wrongRateRun),
    frozenCalibration: APPROVED_TEST_FREEZE,
  });
  assert.match(wrongRateRow.invalid_reason, /main_rate_does_not_match_frozen_calibration/);

  const unapprovedPilot = syntheticRun({ phase: 'pilot' });
  const pilotRow = validateRunEvidence({
    manifest: unapprovedPilot.manifest,
    rawEvidence: parseRawK6Text(unapprovedPilot.rawText),
    summary: summaryFromRun(unapprovedPilot),
  });
  assert.match(pilotRow.invalid_reason, /pilot_frozen_calibration_missing_or_invalid/);
});

test('frozen calibration follows an explicitly referenced amendment and verifies its evidence hash', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lined-task04-frozen-calibration-'));
  const resultPath = path.join(directory, 'calibration', 'amendments', 'A2', 'result.json');
  const frozenPath = path.join(directory, 'calibration', 'frozen-config.json');
  const result = {
    schema_version: 1,
    phase: 'calibration_amendment',
    amendment: 'A2',
    state: 'S0',
    fixture_reference_checksum: FIXTURE_CHECKSUM,
    complete: true,
    decision: 'highest_tested_passing_rate',
    selected_aggregate_rps: 1,
  };
  const frozenConfigHash = computeConfigHash(1, {
    run_kind: 'formal',
    warmup_seconds: PROTOCOL.run_protocol.warmup_seconds,
    measurement_seconds: PROTOCOL.run_protocol.measurement_seconds,
  }).toString('hex');
  const resultBytes = `${JSON.stringify(result, null, 2)}\n`;
  const frozen = {
    schema_version: 1,
    selected_aggregate_rps: 1,
    source_result_path: 'calibration/amendments/A2/result.json',
    source_result_sha256: sha256Text(resultBytes),
    fixture_reference_checksum: FIXTURE_CHECKSUM,
    config_hash: frozenConfigHash,
  };

  try {
    fs.mkdirSync(path.dirname(resultPath), { recursive: true });
    fs.writeFileSync(resultPath, resultBytes);
    fs.writeFileSync(frozenPath, `${JSON.stringify(frozen, null, 2)}\n`);
    const valid = validateFrozenCalibration(directory);
    assert.equal(valid.approved, true);
    assert.equal(valid.source, 'calibration_amendment_a2');
    assert.equal(valid.selected_aggregate_rps, 1);
    assert.deepEqual(valid.validation_errors, []);

    fs.writeFileSync(resultPath, `${JSON.stringify({ ...result, selected_aggregate_rps: 2 }, null, 2)}\n`);
    const tampered = validateFrozenCalibration(directory);
    assert.equal(tampered.approved, false);
    assert.match(tampered.validation_errors.join(';'), /source_result_sha256_mismatch/);
    assert.match(tampered.validation_errors.join(';'), /selected_rps_result_mismatch/);

    fs.rmSync(frozenPath);
    const missing = validateFrozenCalibration(directory);
    assert.equal(missing.approved, false);
    assert.ok(missing.validation_errors.includes('frozen_calibration_config_missing'));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('a selected rate in calibration results alone does not open the formal sample gate', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lined-task04-result-without-freeze-'));
  const resultPath = path.join(directory, 'calibration', 'result.json');
  const result = {
    schema_version: 1,
    phase: 'calibration',
    state: 'S0',
    fixture_reference_checksum: FIXTURE_CHECKSUM,
    complete: true,
    decision: 'highest_tested_passing_rate',
    selected_aggregate_rps: 1,
  };

  try {
    fs.mkdirSync(path.dirname(resultPath), { recursive: true });
    fs.writeFileSync(resultPath, `${JSON.stringify(result, null, 2)}\n`);
    const collection = await collectMetrics({ artifactsDir: directory, staticMetrics: { states: [] } });
    assert.equal(collection.calibration_decisions.original.selected_aggregate_rps, 1);
    assert.equal(collection.calibration_decisions.formal_run_gate.approved, false);
    assert.ok(collection.calibration_decisions.formal_run_gate.validation_errors
      .includes('frozen_calibration_config_missing'));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('calibration, diagnostics and smoke records never enter main summaries', () => {
  const rows = ['calibration', 'calibration_amendment_a1', 'diagnostic', 'smoke'].map((phase) => ({
    run_id: `synthetic-${phase}`,
    phase,
    state: 'S0',
    validity: 'valid',
    main_sample_eligible: false,
    _comparison: {},
    x1_ms: 999,
    x2_ms: 999,
    x3_cpu_ms_per_success: 999,
    x4_error_pct: 99,
  }));
  const summaries = buildMainStateSummaries(rows, { states: [{ state: 'S0', state_commit_sha: STATE.commit, x5_complexity: 14 }] });
  assert.equal(summaries[0].observed_main_run_count, 0);
  assert.equal(summaries[0].status, 'not_started');
  assert.equal(summaries[0].dynamic_metrics.x1_ms.median, null);
});

test('pilot status requires five valid comparable S0 runs and an approved calibration', () => {
  const noPilot = summarizePilotEvidence([], 5, false);
  assert.equal(noPilot.status, 'not_started_calibration_not_approved');
  const rows = [1, 2, 3, 4].map((index) => ({
    run_id: `pilot-S0-${index}`,
    run_slot: `pilot-S0-0${index}`,
    attempt: 1,
    repeat_reason: null,
    phase: 'pilot',
    state: 'S0',
    validity: 'valid',
    pilot_sample_eligible: true,
    _comparison: { target_rps: 1 },
  }));
  assert.equal(summarizePilotEvidence(rows, 5, true).status, 'incomplete');
  rows.push({
    run_id: 'pilot-S0-5',
    run_slot: 'pilot-S0-05',
    attempt: 1,
    repeat_reason: null,
    phase: 'pilot',
    state: 'S0',
    validity: 'valid',
    pilot_sample_eligible: true,
    _comparison: { target_rps: 2 },
  });
  assert.equal(summarizePilotEvidence(rows, 5, true).status, 'noncomparable');
});

test('five-run summaries use run-level values and preserve min, max and range', () => {
  assert.deepEqual(summarizeFiveRunValues([100, 10, 50, 40, 20]), {
    expected_run_count: 5,
    available_run_count: 5,
    median: 40,
    minimum: 10,
    maximum: 100,
    range: 90,
    status: 'complete',
  });
});

test('main summaries require five valid comparable runs and expose incomplete samples', () => {
  const baseIdentity = { config_hash: 'a'.repeat(64), fixture_checksum: FIXTURE_CHECKSUM, target_rps: 10 };
  const rows = [10, 20, 30, 40, 50].map((value, index) => ({
    run_id: `main-S0-${index + 1}`,
    run_slot: `main-S0-0${index + 1}`,
    attempt: 1,
    repeat_reason: null,
    phase: 'main',
    state: 'S0',
    validity: 'valid',
    main_sample_eligible: true,
    _comparison: baseIdentity,
    x1_ms: value,
    x2_ms: value * 2,
    x3_cpu_ms_per_success: value * 3,
    x4_error_pct: value / 10,
  }));
  const staticMetrics = { states: [{ state: 'S0', state_commit_sha: STATE.commit, x5_complexity: 14 }] };
  const complete = buildMainStateSummaries(rows, staticMetrics)[0];
  assert.equal(complete.status, 'complete');
  assert.equal(complete.dynamic_metrics.x1_ms.median, 30);
  assert.equal(complete.dynamic_metrics.x1_ms.minimum, 10);
  assert.equal(complete.dynamic_metrics.x1_ms.maximum, 50);
  assert.equal(complete.dynamic_metrics.x1_ms.range, 40);

  const incomplete = buildMainStateSummaries(rows.slice(0, 4), staticMetrics)[0];
  assert.equal(incomplete.status, 'incomplete');
  assert.equal(incomplete.dynamic_metrics.x1_ms.median, null);
  assert.equal(incomplete.dynamic_metrics.x1_ms.available_run_count, 4);
  assert.deepEqual(incomplete.missing_planned_slots, ['main-S0-05']);
});

test('main summaries mark divergent protocol identities as noncomparable', () => {
  const rows = [1, 2, 3, 4, 5].map((index) => ({
    run_id: `main-S0-${index}`,
    run_slot: `main-S0-0${index}`,
    attempt: 1,
    repeat_reason: null,
    phase: 'main',
    state: 'S0',
    validity: 'valid',
    main_sample_eligible: true,
    _comparison: { config_hash: index === 5 ? 'b'.repeat(64) : 'a'.repeat(64) },
    x1_ms: index,
    x2_ms: index,
    x3_cpu_ms_per_success: index,
    x4_error_pct: index,
  }));
  const summaries = buildMainStateSummaries(rows, { states: [] });
  assert.equal(summaries[0].status, 'noncomparable');
  assert.equal(summaries[0].dynamic_metrics.x1_ms.median, null);
});

test('pilot and main summaries group retries by planned slots and retain every attempt', () => {
  const identity = { config_hash: 'a'.repeat(64), fixture_checksum: FIXTURE_CHECKSUM, target_rps: 1 };
  const mainRows = [1, 2, 3, 4, 5].map((index) => ({
    run_id: `main-S0-${String(index).padStart(2, '0')}-attempt-1`,
    run_slot: `main-S0-${String(index).padStart(2, '0')}`,
    attempt: 1,
    repeat_reason: null,
    phase: 'main',
    state: 'S0',
    validity: 'valid',
    main_sample_eligible: true,
    _comparison: identity,
    x1_ms: index * 10,
    x2_ms: index * 20,
    x3_cpu_ms_per_success: index * 30,
    x4_error_pct: index,
  }));
  mainRows[0] = {
    ...mainRows[0],
    run_id: 'main-S0-01-attempt-2',
    attempt: 2,
    repeat_reason: 'measurement_infrastructure_failure: CPU stats unavailable',
  };
  mainRows.unshift({
    ...mainRows[0],
    run_id: 'main-S0-01-attempt-1',
    attempt: 1,
    validity: 'infrastructure_failure',
    main_sample_eligible: false,
    repeat_reason: null,
    diagnostics: { task03_failure_classification: 'measurement_infrastructure_failure' },
  });
  const mainSummary = buildMainStateSummaries(mainRows, {
    states: [{ state: 'S0', state_commit_sha: STATE.commit, x5_complexity: 14 }],
  })[0];
  assert.equal(mainRows.length, 6);
  assert.equal(mainSummary.observed_main_run_count, 5);
  assert.equal(mainSummary.valid_comparable_main_run_count, 5);
  assert.equal(mainSummary.status, 'complete');
  assert.equal(mainSummary.main_run_ids[0], 'main-S0-01-attempt-2');
  assert.equal(mainSummary.attempt_run_ids.length, 6);
  assert.equal(mainSummary.slot_details[0].status, 'completed_after_retry');
  assert.equal(mainSummary.slot_details[0].attempts[0].repeat_reason, null);

  const pilotRows = [1, 2, 3, 4, 5].map((index) => ({
    run_id: `pilot-S0-${String(index).padStart(2, '0')}-attempt-1`,
    run_slot: `pilot-S0-${String(index).padStart(2, '0')}`,
    attempt: 1,
    repeat_reason: null,
    phase: 'pilot',
    state: 'S0',
    validity: 'valid',
    pilot_sample_eligible: true,
    _comparison: identity,
  }));
  pilotRows[0] = {
    ...pilotRows[0],
    run_id: 'pilot-S0-01-attempt-2',
    attempt: 2,
    repeat_reason: 'measurement_infrastructure_failure: CPU stats unavailable',
  };
  pilotRows.unshift({
    ...pilotRows[0],
    run_id: 'pilot-S0-01-attempt-1',
    attempt: 1,
    validity: 'infrastructure_failure',
    pilot_sample_eligible: false,
    repeat_reason: null,
    diagnostics: { task03_failure_classification: 'measurement_infrastructure_failure' },
  });
  const pilotSummary = summarizePilotEvidence(pilotRows, 5, true);
  assert.equal(pilotSummary.record_count, 6);
  assert.equal(pilotSummary.observed_run_count, 5);
  assert.equal(pilotSummary.valid_comparable_run_count, 5);
  assert.equal(pilotSummary.status, 'complete');
  assert.equal(pilotSummary.run_ids[0], 'pilot-S0-01-attempt-2');
  assert.equal(pilotSummary.attempt_run_ids.length, 6);
});

test('duplicate valid attempts are ambiguous and cannot be chosen by a favorable metric', () => {
  const identity = { config_hash: 'a'.repeat(64), fixture_checksum: FIXTURE_CHECKSUM, target_rps: 1 };
  const rows = [1, 2, 3, 4, 5].map((index) => ({
    run_id: `main-S0-${String(index).padStart(2, '0')}-attempt-1`,
    run_slot: `main-S0-${String(index).padStart(2, '0')}`,
    attempt: 1,
    phase: 'main',
    state: 'S0',
    validity: 'valid',
    main_sample_eligible: true,
    _comparison: identity,
    x1_ms: index * 10,
    x2_ms: index,
    x3_cpu_ms_per_success: index,
    x4_error_pct: index,
  }));
  rows.push({ ...rows[0], run_id: 'main-S0-01-attempt-2', attempt: 2, x1_ms: 1 });
  const summary = buildMainStateSummaries(rows, { states: [] })[0];
  assert.equal(summary.observed_main_run_count, 5);
  assert.equal(summary.valid_comparable_main_run_count, 4);
  assert.equal(summary.status, 'incomplete');
  assert.deepEqual(summary.ambiguous_duplicate_valid_attempts[0].run_ids, [
    'main-S0-01-attempt-1',
    'main-S0-01-attempt-2',
  ]);
  assert.equal(summary.main_run_ids.includes('main-S0-01-attempt-1'), false);
  assert.equal(summary.main_run_ids.includes('main-S0-01-attempt-2'), false);
  assert.equal(summary.dynamic_metrics.x1_ms.median, null);
});

test('a valid retry does not replace an earlier attempt with adverse service evidence', () => {
  const identity = { config_hash: 'a'.repeat(64), fixture_checksum: FIXTURE_CHECKSUM, target_rps: 1 };
  const rows = [1, 2, 3, 4, 5].map((index) => ({
    run_id: `main-S0-${String(index).padStart(2, '0')}-attempt-1`,
    run_slot: `main-S0-${String(index).padStart(2, '0')}`,
    attempt: 1,
    phase: 'main',
    state: 'S0',
    validity: 'valid',
    main_sample_eligible: true,
    _comparison: identity,
    x1_ms: index * 10,
    x2_ms: index,
    x3_cpu_ms_per_success: index,
    x4_error_pct: index,
  }));
  rows[0] = { ...rows[0], run_id: 'main-S0-01-attempt-2', attempt: 2 };
  rows.unshift({
    ...rows[0],
    run_id: 'main-S0-01-attempt-1',
    attempt: 1,
    validity: 'invalid',
    main_sample_eligible: false,
    failed_requests: 2,
    dropped_iterations: 1,
    diagnostics: { timeout_count: 1, auth_or_fixture_failures: 0 },
  });
  const summary = buildMainStateSummaries(rows, { states: [] })[0];
  assert.equal(summary.status, 'incomplete');
  assert.equal(summary.main_run_ids.includes('main-S0-01-attempt-2'), false);
  assert.deepEqual(summary.preserved_adverse_attempts[0], {
    run_slot: 'main-S0-01',
    run_ids: ['main-S0-01-attempt-1'],
  });
  assert.equal(summary.slot_details[0].status, 'preserved_adverse_attempt_blocks_retry_selection');
});
