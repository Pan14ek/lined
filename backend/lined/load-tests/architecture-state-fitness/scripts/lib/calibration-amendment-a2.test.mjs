import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { calibrationCandidatePasses } from './calibration.mjs';
import { PROTOCOL, computeConfigHash } from './task03-config.mjs';
import {
  evaluateA2Candidate,
  reevaluateCalibrationA2,
  selectHighestA2Candidate,
  task04CalibrationSource,
  verifyCalibrationCandidate,
  verifyFrozenA2,
  verifyTask03FrozenContract,
  verifyTask04A2Compatibility,
} from './calibration-amendment-a2.mjs';

const FIXTURE_CHECKSUM = PROTOCOL.fixture_reference.checksum;

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2) + '\n');
}

function createFixture() {
  const workload = Array.from({ length: 1000 }, (_, index) => {
    const lobbyId = index + 1;
    const ownerId = index + 10001;
    const memberIds = Array.from({ length: 10 }, (_, memberIndex) => index * 10 + memberIndex + 1);
    memberIds[0] = ownerId;
    return { lobbyId, ownerId, memberIds };
  });
  return {
    checksum: FIXTURE_CHECKSUM,
    window: PROTOCOL.fixture_window,
    counts: {
      users: 10000,
      lobbies: 1000,
      lobbyMembers: 10000,
      membersPerLobby: 10,
      eventsPerUser: 50,
      totalEvents: 500000,
    },
    workload,
  };
}

function percentile95(values) {
  const sorted = [...values].sort((left, right) => left - right);
  const position = (sorted.length - 1) * 0.95;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  return sorted[lower] + ((sorted[upper] - sorted[lower]) * (position - lower));
}

function rawPoint(metric, endpoint, value) {
  return JSON.stringify({
    type: 'Point',
    metric,
    data: {
      time: '2026-12-05T10:00:00.000Z',
      value,
      tags: { endpoint, phase: 'measurement' },
    },
  });
}

function createSyntheticRun(outputDir, fixture, { targetRps = 1, runId = 'synthetic-A2-S0-rps-1' } = {}) {
  const runDirectory = path.join(outputDir, 'runs', 'synthetic', runId);
  const requestSequence = fixture.workload
    .map((entry) => ({ lobby_id: entry.lobbyId, user_id: entry.ownerId }))
    .sort((left, right) => left.lobby_id - right.lobby_id);
  const requestSequenceHash = sha256(Buffer.from(JSON.stringify({
    window: fixture.window,
    workload: requestSequence,
  })));
  writeJson(path.join(runDirectory, 'request-sequence.json'), {
    window: fixture.window,
    request_sequence: requestSequence,
    sha256: requestSequenceHash,
    selection: 'synthetic test fixture',
  });
  const expectedPerEndpoint = (targetRps * PROTOCOL.run_protocol.measurement_seconds) / 2;
  const endpointRecords = {};
  const summaryMetrics = {};
  const rawLines = [];
  for (const endpoint of ['conflicts', 'free_slots']) {
    const durations = Array.from({ length: expectedPerEndpoint }, (_, index) =>
      endpoint === 'free_slots' ? 1200 + index : 10 + index);
    for (let index = 0; index < expectedPerEndpoint; index += 1) {
      rawLines.push(rawPoint('request_attempts', endpoint, 1));
      rawLines.push(rawPoint('request_successes', endpoint, 1));
      rawLines.push(rawPoint('endpoint_response_duration_ms', endpoint, durations[index]));
    }
    const p95 = percentile95(durations);
    endpointRecords[endpoint] = {
      attempted_requests: expectedPerEndpoint,
      successful_requests: expectedPerEndpoint,
      failed_requests: 0,
      auth_or_fixture_failures: 0,
      response_structure_failures: 0,
      response_time_ms: {
        count: expectedPerEndpoint,
        min: Math.min(...durations),
        avg: durations.reduce((sum, value) => sum + value, 0) / durations.length,
        median: durations[Math.floor(durations.length / 2)],
        p95,
        p99: Math.max(...durations),
        max: Math.max(...durations),
      },
      expected_attempts: expectedPerEndpoint,
      arrival_schedule_sustained: true,
      observed_rps: targetRps / 2,
    };
    summaryMetrics['endpoint_response_duration_ms{endpoint:' + endpoint + ',phase:measurement}'] = {
      values: { 'p(95)': p95 },
    };
  }
  const rawPath = path.join(runDirectory, 'measurement', 'raw.json');
  const summaryPath = path.join(runDirectory, 'measurement', 'summary.json');
  const warmupRawPath = path.join(runDirectory, 'warmup', 'raw.json');
  const warmupSummaryPath = path.join(runDirectory, 'warmup', 'summary.json');
  fs.mkdirSync(path.dirname(rawPath), { recursive: true });
  fs.mkdirSync(path.dirname(warmupRawPath), { recursive: true });
  fs.writeFileSync(rawPath, rawLines.join('\n') + '\n');
  writeJson(summaryPath, { metrics: summaryMetrics });
  fs.writeFileSync(warmupRawPath, '{"type":"synthetic-warmup-evidence"}\n');
  writeJson(warmupSummaryPath, { synthetic: true });
  const cpuElapsed = { backend: 100, postgres: 200 };
  const cpuDeltas = { backend: 10, postgres: 20 };
  const candidate = {
    target_rps: targetRps,
    endpoint_p95_ms: {
      conflicts: endpointRecords.conflicts.response_time_ms.p95,
      free_slots: endpointRecords.free_slots.response_time_ms.p95,
    },
    failed_request_rate_pct: 0,
    container_cpu_utilization_pct: { backend: 5, postgres: 5 },
    dropped_iterations: 0,
    generator_schedule_sustained: true,
    validity: 'valid',
    run_id: runId,
    evidence_path: 'runs/synthetic/' + runId + '/manifest.json',
  };
  const manifest = {
    run_id: runId,
    phase: 'calibration-amendment-A1',
    run_kind: 'formal',
    state: 'S0',
    state_commit_sha: PROTOCOL.architecture_states.S0.commit,
    fixture_checksum: FIXTURE_CHECKSUM,
    fixture_reference_checksum: FIXTURE_CHECKSUM,
    config_hash: 'a'.repeat(64),
    request_sequence_sha256: requestSequenceHash,
    target_rps: targetRps,
    scheduled_arrival_seconds: PROTOCOL.run_protocol.measurement_seconds,
    attempted_requests: targetRps * PROTOCOL.run_protocol.measurement_seconds,
    successful_requests: targetRps * PROTOCOL.run_protocol.measurement_seconds,
    failed_requests: 0,
    failed_request_rate_pct: 0,
    dropped_iterations: 0,
    completed_iterations: targetRps * PROTOCOL.run_protocol.measurement_seconds,
    http_auth_or_fixture_failures: 0,
    response_structure_failures: 0,
    backend_cpu_delta_s: cpuDeltas.backend,
    db_cpu_delta_s: cpuDeltas.postgres,
    cpu_counter_elapsed_seconds: cpuElapsed,
    backend_resources: {
      cpu_limit_cores: 2,
      memory_limit_bytes: 3221225472,
      running: true,
      oom_killed: false,
    },
    database_resources: {
      cpu_limit_cores: 2,
      memory_limit_bytes: 3221225472,
      running: true,
      oom_killed: false,
    },
    environment: { docker_desktop: { cpu_cores: 10 } },
    boundary_policy: {
      cache_preparation: 'Separate 120-second constant-arrival-rate warmup.',
      drain: '4000ms request timeout, 5s gracefulStop.',
    },
    boundary_validation: { within_expected_drain_bound: true },
    arrival_rate_plan: {
      rate_per_scenario: targetRps % 2 ? targetRps : targetRps / 2,
      time_unit: targetRps % 2 ? '2s' : '1s',
      endpoint_rps: targetRps / 2,
      aggregate_rps: targetRps,
      scenario_start_offset_ms: 1000,
      scenario_duration_seconds: 299,
    },
    generator_health: {
      schedule_sustained: true,
      expected_requests_per_endpoint: expectedPerEndpoint,
      actual_requests_per_endpoint: {
        conflicts: expectedPerEndpoint,
        free_slots: expectedPerEndpoint,
      },
      dropped_iterations: 0,
      k6_completed_iterations: targetRps * PROTOCOL.run_protocol.measurement_seconds,
      process_exit_code: 0,
      vus: { allocated_max: 2048 },
    },
    endpoints: endpointRecords,
    measurement_evidence: {
      raw_path: 'runs/synthetic/' + runId + '/measurement/raw.json',
      summary_path: 'runs/synthetic/' + runId + '/measurement/summary.json',
      attempted_requests: targetRps * PROTOCOL.run_protocol.measurement_seconds,
      successful_requests: targetRps * PROTOCOL.run_protocol.measurement_seconds,
      failed_requests: 0,
      dropped_iterations: 0,
      k6_process_exit_code: 0,
      endpoints: endpointRecords,
    },
    warmup_evidence: {
      raw_path: 'runs/synthetic/' + runId + '/warmup/raw.json',
      summary_path: 'runs/synthetic/' + runId + '/warmup/summary.json',
    },
    measurement_start_utc: '2026-12-05T10:00:00.000Z',
    measurement_end_utc: '2026-12-05T10:05:00.000Z',
    validity: 'valid',
    failure_classification: 'measured_architecture_outcome',
  };
  writeJson(path.join(runDirectory, 'manifest.json'), manifest);
  return { candidate, manifest, requestSequenceHash };
}

function calibrationResultCandidate(rate, prefix) {
  return {
    target_rps: rate,
    endpoint_p95_ms: { conflicts: 1, free_slots: 2 },
    failed_request_rate_pct: 100,
    container_cpu_utilization_pct: { backend: 2, postgres: 99 },
    dropped_iterations: 0,
    generator_schedule_sustained: true,
    validity: 'valid',
    run_id: prefix + '-rps-' + rate,
    evidence_path: 'runs/' + prefix + '/' + prefix + '-rps-' + rate + '/manifest.json',
  };
}

test('original and A1 P95 selection rules remain unchanged', () => {
  assert.equal(PROTOCOL.calibration.thresholds.endpoint_p95_ms_max, 1000);
  assert.equal(PROTOCOL.calibration_amendments.A1.aggregate_rates_rps.join(','), '1,2,5,10,15,20');
  const candidate = {
    endpoint_p95_ms: { conflicts: 100, free_slots: 1370.8 },
    failed_request_rate_pct: 0,
    container_cpu_utilization_pct: { backend: 5, postgres: 58 },
    dropped_iterations: 0,
    generator_schedule_sustained: true,
  };
  assert.equal(calibrationCandidatePasses(candidate, PROTOCOL.calibration.thresholds), false);
});

test('A2 permits an endpoint P95 violation when its workload criteria pass', () => {
  const candidate = {
    endpoint_p95_ms: { conflicts: 108.6, free_slots: 1370.8 },
    failed_request_rate_pct: 0,
    container_cpu_utilization_pct: { backend: 2.67, postgres: 58.32 },
    dropped_iterations: 0,
    generator_schedule_sustained: true,
  };
  assert.equal(evaluateA2Candidate(candidate).passes, true);
  assert.equal(calibrationCandidatePasses(candidate, PROTOCOL.calibration.thresholds), false);
});

test('A2 rejects excessive errors, CPU, dropped work, and incomplete schedules', () => {
  const base = {
    failed_request_rate_pct: 0,
    container_cpu_utilization_pct: { backend: 2, postgres: 10 },
    dropped_iterations: 0,
    generator_schedule_sustained: true,
  };
  for (const [field, value, reason] of [
    ['failed_request_rate_pct', 1.01, 'failed_request_rate_pct'],
    ['backend_cpu', 85.01, 'backend_cpu_utilization_pct'],
    ['postgres_cpu', 85.01, 'postgres_cpu_utilization_pct'],
    ['dropped_iterations', 1, 'dropped_iterations'],
    ['generator_schedule_sustained', false, 'exact_sustained_arrival_schedule'],
  ]) {
    const candidate = structuredClone(base);
    if (field === 'backend_cpu') {
      candidate.container_cpu_utilization_pct.backend = value;
    } else if (field === 'postgres_cpu') {
      candidate.container_cpu_utilization_pct.postgres = value;
    } else {
      candidate[field] = value;
    }
    assert.deepEqual(evaluateA2Candidate(candidate), { passes: false, failed_criteria: [reason] });
  }
});

test('selection chooses the highest verified passing rate', () => {
  const candidates = [1, 2, 5, 10].map((rate) => ({
    target_rps: rate,
    evidence_verified: true,
    a2_selection: { passes: rate !== 10 },
  }));
  candidates.push({
    target_rps: 20,
    evidence_verified: false,
    a2_selection: { passes: true },
  });
  assert.equal(selectHighestA2Candidate(candidates).target_rps, 5);
});

test('candidate verifier recomputes raw counts and P95 while retaining a high P95', async () => {
  const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lined-a2-synthetic-evidence-'));
  try {
    const fixture = createFixture();
    const { candidate } = createSyntheticRun(outputDir, fixture);
    const verified = await verifyCalibrationCandidate(outputDir, fixture, {
      candidate,
      sourceResultPath: 'calibration/amendments/A1/result.json',
      sourceResultSha256: 'b'.repeat(64),
      expectedPhase: 'calibration-amendment-A1',
    });
    assert.equal(verified.evidence_verified, true);
    assert.equal(verified.attempted_requests, 300);
    assert.equal(verified.successful_requests, 300);
    assert.equal(verified.endpoint_p95_ms.free_slots > 1000, true);
    assert.equal(verified.a2_selection.passes, true);

    const rawPath = path.join(outputDir, 'runs/synthetic', candidate.run_id, 'measurement/raw.json');
    const lines = fs.readFileSync(rawPath, 'utf8').trimEnd().split('\n');
    const incomplete = lines.filter((line) => {
      const point = JSON.parse(line);
      return !(point.metric === 'request_attempts'
        && point.data.tags.endpoint === 'conflicts');
    });
    fs.writeFileSync(rawPath, incomplete.join('\n') + '\n');
    await assert.rejects(
      verifyCalibrationCandidate(outputDir, fixture, {
        candidate,
        sourceResultPath: 'calibration/amendments/A1/result.json',
        sourceResultSha256: 'b'.repeat(64),
        expectedPhase: 'calibration-amendment-A1',
      }),
      /conflicts exact scheduled request count/,
    );
  } finally {
    fs.rmSync(outputDir, { recursive: true, force: true });
  }
});

test('missing source evidence blocks reevaluation without creating A2 outputs', async () => {
  const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lined-a2-missing-source-'));
  try {
    await assert.rejects(reevaluateCalibrationA2({ outputDir }), /Original calibration result is missing/);
    assert.equal(fs.existsSync(path.join(outputDir, 'calibration/amendments/A2/result.json')), false);
    assert.equal(fs.existsSync(path.join(outputDir, 'calibration/frozen-config.json')), false);
  } finally {
    fs.rmSync(outputDir, { recursive: true, force: true });
  }
});

test('A1 source hash must pin the original result', async () => {
  const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lined-a2-source-hash-'));
  try {
    const original = {
      complete: true,
      decision: 'no_candidate_passed',
      selected_aggregate_rps: null,
      fixture_reference_checksum: FIXTURE_CHECKSUM,
    };
    const originalPath = path.join(outputDir, 'calibration/result.json');
    writeJson(originalPath, original);
    writeJson(path.join(outputDir, 'calibration/amendments/A1/result.json'), {
      complete: true,
      amendment: 'A1',
      decision: 'no_candidate_passed',
      selected_aggregate_rps: null,
      original_result_path: 'calibration/result.json',
      original_result_sha256: '0'.repeat(64),
    });
    await assert.rejects(reevaluateCalibrationA2({ outputDir }), /A1 original result SHA-256 mismatch/);
    assert.equal(fs.existsSync(path.join(outputDir, 'calibration/amendments/A2/result.json')), false);
  } finally {
    fs.rmSync(outputDir, { recursive: true, force: true });
  }
});

test('original and A1 result bytes remain untouched when evidence is incomplete', async () => {
  const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lined-a2-history-'));
  try {
    const originalRates = PROTOCOL.calibration.aggregate_rates_rps;
    const a1Rates = PROTOCOL.calibration_amendments.A1.aggregate_rates_rps;
    const originalCandidates = originalRates.map((rate) => calibrationResultCandidate(rate, 'calibration'));
    const original = {
      complete: true,
      phase: 'calibration',
      state: 'S0',
      fixture_reference_checksum: FIXTURE_CHECKSUM,
      thresholds: {
        endpoint_p95_ms_max: 1000,
        failed_request_rate_pct_max: 1,
        mean_container_cpu_utilization_pct_max: 85,
        dropped_iterations_max: 0,
      },
      tested_rates_rps: originalRates,
      candidates: originalCandidates,
      selected_aggregate_rps: null,
      decision: 'no_candidate_passed',
    };
    const originalPath = path.join(outputDir, 'calibration/result.json');
    writeJson(originalPath, original);
    const originalBytes = fs.readFileSync(originalPath);
    const addedCandidates = a1Rates.map((rate) => calibrationResultCandidate(rate, 'calibration-A1'));
    const a1 = {
      complete: true,
      phase: 'calibration_amendment',
      amendment: 'A1',
      fixture_reference_checksum: FIXTURE_CHECKSUM,
      original_result_path: 'calibration/result.json',
      original_result_sha256: sha256(originalBytes),
      thresholds: { ...original.thresholds },
      original_tested_rates_rps: originalRates,
      added_tested_rates_rps: a1Rates,
      tested_rates_rps: [...originalRates, ...a1Rates].sort((left, right) => left - right),
      original_candidates: originalCandidates,
      added_candidates: addedCandidates,
      candidates: [...originalCandidates, ...addedCandidates],
      selected_aggregate_rps: null,
      decision: 'no_candidate_passed',
    };
    const a1Path = path.join(outputDir, 'calibration/amendments/A1/result.json');
    writeJson(a1Path, a1);
    const a1Bytes = fs.readFileSync(a1Path);
    await assert.rejects(reevaluateCalibrationA2({ outputDir }), /Task 02 workload manifest is missing/);
    assert.deepEqual(fs.readFileSync(originalPath), originalBytes);
    assert.deepEqual(fs.readFileSync(a1Path), a1Bytes);
    assert.equal(fs.existsSync(path.join(outputDir, 'calibration/amendments/A2/result.json')), false);
  } finally {
    fs.rmSync(outputDir, { recursive: true, force: true });
  }
});

test('A2 frozen config satisfies Task 03 and Task 04 provenance contracts', async () => {
  const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lined-a2-frozen-contract-'));
  try {
    const result = {
      schema_version: 1,
      phase: 'calibration_amendment',
      amendment: 'A2',
      complete: true,
      state: 'S0',
      fixture_reference_checksum: FIXTURE_CHECKSUM,
      selected_aggregate_rps: 1,
    };
    const resultBytes = Buffer.from(JSON.stringify(result) + '\n');
    const configHash = computeConfigHash(1, {
      run_kind: 'formal',
      warmup_seconds: PROTOCOL.run_protocol.warmup_seconds,
      measurement_seconds: PROTOCOL.run_protocol.measurement_seconds,
    }).toString('hex');
    const frozen = {
      schema_version: 1,
      selected_aggregate_rps: 1,
      source_result_path: 'calibration/amendments/A2/result.json',
      source_result_sha256: sha256(resultBytes),
      fixture_reference_checksum: FIXTURE_CHECKSUM,
      config_hash: configHash,
    };
    assert.equal(verifyTask03FrozenContract({
      frozen,
      result,
      resultBytes,
      fixtureChecksum: FIXTURE_CHECKSUM,
      configHash,
    }).valid, true);
    assert.equal(task04CalibrationSource(frozen.source_result_path), 'calibration_amendment_a2');
    assert.equal(verifyTask04A2Compatibility({
      outputDir,
      frozen,
      result,
      resultBytes,
      fixtureChecksum: FIXTURE_CHECKSUM,
      configHash,
    }).valid, true);
    fs.mkdirSync(path.join(outputDir, 'calibration/amendments/A2'), { recursive: true });
    fs.writeFileSync(path.join(outputDir, frozen.source_result_path), resultBytes);
    writeJson(path.join(outputDir, 'calibration/frozen-config.json'), frozen);
    assert.equal(verifyFrozenA2(outputDir).verified, true);
    const task04CollectorPath = path.resolve(
      process.env.TASK04_COLLECTOR_PATH ?? 'scripts/lib/metrics-collector.mjs',
    );
    if (fs.existsSync(task04CollectorPath)) {
      const { validateFrozenCalibration } = await import(pathToFileURL(task04CollectorPath).href);
      const collectorResult = validateFrozenCalibration(outputDir);
      assert.equal(collectorResult.approved, true, JSON.stringify(collectorResult.validation_errors));
    } else {
      assert.equal(verifyTask04A2Compatibility({
        outputDir,
        frozen,
        result,
        resultBytes,
        fixtureChecksum: FIXTURE_CHECKSUM,
        configHash,
      }).recognized_source, 'calibration_amendment_a2');
    }
  } finally {
    fs.rmSync(outputDir, { recursive: true, force: true });
  }
});

test('reevaluation refuses to overwrite an existing frozen configuration', async () => {
  const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lined-a2-no-overwrite-'));
  try {
    const frozenPath = path.join(outputDir, 'calibration/frozen-config.json');
    fs.mkdirSync(path.dirname(frozenPath), { recursive: true });
    fs.writeFileSync(frozenPath, 'existing frozen evidence\n');
    await assert.rejects(reevaluateCalibrationA2({ outputDir }), /refusing to overwrite it/);
    assert.equal(fs.readFileSync(frozenPath, 'utf8'), 'existing frozen evidence\n');
    assert.equal(fs.existsSync(path.join(outputDir, 'calibration/amendments/A2/result.json')), false);
  } finally {
    fs.rmSync(outputDir, { recursive: true, force: true });
  }
});
