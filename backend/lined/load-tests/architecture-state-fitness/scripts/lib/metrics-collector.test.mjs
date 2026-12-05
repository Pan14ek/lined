import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  aggregateRawK6Point,
  buildMainStateSummaries,
  calculateDynamicMetrics,
  createRawEvidenceAccumulator,
  extractK6P95,
  parseRawK6Text,
  summarizePilotEvidence,
  summarizeFiveRunValues,
  validateRunEvidence,
  sha256Text,
} from './metrics-collector.mjs';
import { computeConfigHash, PROTOCOL } from './task03-config.mjs';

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

function buildEndpointManifest(config) {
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
    observed_rps: config.attempts / 300,
    expected_attempts: config.attempts,
  };
}

function syntheticRun({ phase = 'main', successCount = 7, failureCount = 3, timeoutCount = 0, state = 'S0', configHash = null } = {}) {
  const endpointConfig = {
    conflicts: {
      attempts: 10,
      successes: successCount,
      failures: failureCount,
      authFailures: 0,
      structureFailures: failureCount,
      timeoutCount,
      durationMs: timeoutCount > 0 ? 4002.5 : 80,
      p95: timeoutCount > 0 ? 4002.5 : 80,
    },
    free_slots: {
      attempts: 10,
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
    attempted_requests: 20,
    successful_requests: successCount * 2,
    failed_requests: failureCount * 2,
    dropped_iterations: 0,
    completed_iterations: 20,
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
  const manifestEndpoints = Object.fromEntries(Object.entries(endpointConfig).map(([name, config]) => [name, buildEndpointManifest(config)]));
  const runKind = phase === 'smoke' ? 'smoke' : phase === 'diagnostic' ? 'diagnostic' : 'formal';
  const manifest = {
    run_id: `synthetic-${phase}-${state}`,
    phase,
    run_kind: runKind,
    state,
    state_commit_sha: PROTOCOL.architecture_states[state].commit,
    backend_image_reference: PROTOCOL.architecture_states[state].image,
    backend_image_id: backendImageId,
    fixture_checksum: FIXTURE_CHECKSUM,
    fixture_reference_checksum: FIXTURE_CHECKSUM,
    config_hash: configHash ?? expectedConfigHash(1, runKind),
    request_sequence_sha256: 'a'.repeat(64),
    target_rps: 1,
    observed_rps: 20 / 300,
    scheduled_arrival_seconds: 300,
    measurement_start_utc: BASE_TIME,
    measurement_end_utc: END_TIME,
    endpoints: manifestEndpoints,
    ...totals,
    failed_request_rate_pct: failureCount * 10,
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
    generator_health: { schedule_sustained: true, dropped_iterations: 0 },
  };
  return { manifest, rawText: buildRawText(endpointConfig), endpointConfig };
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
  const run = syntheticRun({ successCount: 0, failureCount: 10, timeoutCount: 10 });
  const row = validated(run);
  assert.equal(row.validity, 'valid');
  assert.equal(row.x1_ms, 4002.5);
  assert.equal(row.x2_ms, 4001.5);
  assert.equal(row.x3_cpu_ms_per_success, null);
  assert.equal(row.x4_error_pct, 100);
  assert.equal(row.diagnostics.timeout_count, 20);
  assert.equal(row.dropped_iterations, 0);
  assert.equal(row.diagnostics.task03_failure_classification, 'measured_architecture_outcome');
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

test('main evidence requires an approved calibration rate and exact rate match', () => {
  const unapprovedRun = syntheticRun();
  const unapprovedRow = validateRunEvidence({
    manifest: unapprovedRun.manifest,
    rawEvidence: parseRawK6Text(unapprovedRun.rawText),
    summary: summaryFromRun(unapprovedRun),
    frozenCalibrationRate: null,
  });
  assert.match(unapprovedRow.invalid_reason, /main_calibration_not_approved/);
  assert.equal(unapprovedRow.main_sample_eligible, false);

  const wrongRateRun = syntheticRun();
  wrongRateRun.manifest.target_rps = 2;
  wrongRateRun.manifest.config_hash = expectedConfigHash(2);
  const wrongRateRow = validateRunEvidence({
    manifest: wrongRateRun.manifest,
    rawEvidence: parseRawK6Text(wrongRateRun.rawText),
    summary: summaryFromRun(wrongRateRun),
    frozenCalibrationRate: 1,
  });
  assert.match(wrongRateRow.invalid_reason, /main_rate_does_not_match_frozen_calibration/);

  const unapprovedPilot = syntheticRun({ phase: 'pilot' });
  const pilotRow = validateRunEvidence({
    manifest: unapprovedPilot.manifest,
    rawEvidence: parseRawK6Text(unapprovedPilot.rawText),
    summary: summaryFromRun(unapprovedPilot),
    frozenCalibrationRate: null,
  });
  assert.match(pilotRow.invalid_reason, /pilot_calibration_not_approved/);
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
    phase: 'pilot',
    state: 'S0',
    validity: 'valid',
    _comparison: { target_rps: 1 },
  }));
  assert.equal(summarizePilotEvidence(rows, 5, true).status, 'incomplete');
  rows.push({
    run_id: 'pilot-S0-5',
    phase: 'pilot',
    state: 'S0',
    validity: 'valid',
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
});

test('main summaries mark divergent protocol identities as noncomparable', () => {
  const rows = [1, 2, 3, 4, 5].map((index) => ({
    run_id: `main-S0-${index}`,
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
