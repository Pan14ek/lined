import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createReadStream } from 'node:fs';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

import { computeConfigHash, OUTPUT_DIR, PROTOCOL } from './task03-config.mjs';

const ENDPOINTS = ['conflicts', 'free_slots'];
const COUNTERS = [
  'request_attempts',
  'request_successes',
  'request_failures',
  'auth_or_fixture_failures',
  'response_structure_failures',
];
const APPROVAL = {
  approved: true,
  amendment: 'A2',
  approved_on: '2026-12-05',
  owner_approved_selected_aggregate_rps: 1,
};
const EXPECTED_CONTAINER = {
  cpu_limit_cores: 2,
  memory_limit_bytes: 3221225472,
};
const TASK03_HASH_PARAMETERS = {
  run_kind: 'formal',
  warmup_seconds: PROTOCOL.run_protocol.warmup_seconds,
  measurement_seconds: PROTOCOL.run_protocol.measurement_seconds,
};
const HARNESS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export const A2_CRITERIA = Object.freeze({
  failed_request_rate_pct_max: 1,
  mean_container_cpu_utilization_pct_max: 85,
  dropped_iterations_max: 0,
  exact_sustained_arrival_schedule: true,
  endpoint_p95_recorded: true,
});

function fail(message) {
  throw new Error(message);
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function readJsonFile(filePath, label) {
  if (!fs.existsSync(filePath)) {
    fail(label + ' is missing: ' + filePath);
  }
  const bytes = fs.readFileSync(filePath);
  try {
    return { value: JSON.parse(bytes.toString('utf8')), bytes, sha256: sha256(bytes) };
  } catch (error) {
    fail(label + ' is invalid JSON: ' + error.message);
  }
}

function outputPath(outputDir, relativePath, label) {
  if (typeof relativePath !== 'string' || relativePath.length === 0 || path.isAbsolute(relativePath)) {
    fail(label + ' must be a non-empty relative path.');
  }
  const root = path.resolve(outputDir);
  const resolved = path.resolve(root, relativePath);
  const relative = path.relative(root, resolved);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    fail(label + ' escapes the artifact directory.');
  }
  return resolved;
}

function normalized(value) {
  if (Array.isArray(value)) {
    return value.map(normalized);
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, normalized(value[key])]));
  }
  return value;
}

function sameJson(left, right) {
  return JSON.stringify(normalized(left)) === JSON.stringify(normalized(right));
}

function assertEqual(actual, expected, label) {
  if (actual !== expected) {
    fail(label + ' mismatch: expected ' + JSON.stringify(expected) + ', found ' + JSON.stringify(actual) + '.');
  }
}

function assertClose(actual, expected, label) {
  if (!Number.isFinite(actual) || !Number.isFinite(expected)) {
    fail(label + ' is missing or non-finite.');
  }
  const tolerance = Math.max(1e-7, Math.abs(expected) * 1e-9);
  if (Math.abs(actual - expected) > tolerance) {
    fail(label + ' mismatch: expected ' + expected + ', found ' + actual + '.');
  }
}

function expectedPreviousCriteria(original, amendmentA1) {
  const thresholdFields = [
    'endpoint_p95_ms_max',
    'failed_request_rate_pct_max',
    'mean_container_cpu_utilization_pct_max',
    'dropped_iterations_max',
  ];
  for (const field of thresholdFields) {
    assertEqual(
      amendmentA1.thresholds?.[field],
      original.thresholds?.[field],
      'A1/original calibration threshold ' + field,
    );
  }
  assertEqual(original.thresholds?.endpoint_p95_ms_max, 1000, 'historical endpoint P95 threshold');
  assertEqual(original.thresholds?.failed_request_rate_pct_max, 1, 'historical failed-request threshold');
  assertEqual(original.thresholds?.mean_container_cpu_utilization_pct_max, 85, 'historical CPU threshold');
  assertEqual(original.thresholds?.dropped_iterations_max, 0, 'historical dropped-iteration threshold');
  return {
    endpoint_p95_ms_max: original.thresholds.endpoint_p95_ms_max,
    failed_request_rate_pct_max: original.thresholds.failed_request_rate_pct_max,
    mean_container_cpu_utilization_pct_max: original.thresholds.mean_container_cpu_utilization_pct_max,
    dropped_iterations_max: original.thresholds.dropped_iterations_max,
    exact_sustained_arrival_schedule: true,
  };
}

function validateSourceResults(outputDir) {
  const originalPath = path.join(outputDir, 'calibration', 'result.json');
  const a1Path = path.join(outputDir, 'calibration', 'amendments', 'A1', 'result.json');
  const originalFile = readJsonFile(originalPath, 'Original calibration result');
  const a1File = readJsonFile(a1Path, 'A1 calibration result');
  const original = originalFile.value;
  const amendmentA1 = a1File.value;

  assertEqual(original.complete, true, 'Original calibration completeness');
  assertEqual(original.decision, 'no_candidate_passed', 'Original calibration decision');
  assertEqual(original.selected_aggregate_rps, null, 'Original selected rate');
  assertEqual(amendmentA1.complete, true, 'A1 calibration completeness');
  assertEqual(amendmentA1.amendment, 'A1', 'A1 identity');
  assertEqual(amendmentA1.decision, 'no_candidate_passed', 'A1 calibration decision');
  assertEqual(amendmentA1.selected_aggregate_rps, null, 'A1 selected rate');
  assertEqual(amendmentA1.original_result_path, 'calibration/result.json', 'A1 original result path');
  assertEqual(amendmentA1.original_result_sha256, originalFile.sha256, 'A1 original result SHA-256');
  assertEqual(original.fixture_reference_checksum, PROTOCOL.fixture_reference.checksum, 'Original fixture checksum');
  assertEqual(amendmentA1.fixture_reference_checksum, PROTOCOL.fixture_reference.checksum, 'A1 fixture checksum');
  assertEqual(
    amendmentA1.original_tested_rates_rps?.join(','),
    original.tested_rates_rps?.join(','),
    'A1 original tested rates',
  );
  if (!sameJson(amendmentA1.original_candidates, original.candidates)) {
    fail('A1 changed the original calibration candidate records.');
  }

  const oldRates = original.tested_rates_rps;
  const addedRates = amendmentA1.added_tested_rates_rps;
  if (!Array.isArray(oldRates) || !Array.isArray(addedRates) || !Array.isArray(amendmentA1.tested_rates_rps)) {
    fail('Calibration results do not contain complete rate lists.');
  }
  const allRates = [...oldRates, ...addedRates].sort((left, right) => left - right);
  if (!sameJson(allRates, amendmentA1.tested_rates_rps)) {
    fail('A1 combined rate list does not match the original and added rates.');
  }
  if (new Set(allRates).size !== 11) {
    fail('Expected eleven distinct historical calibration rates.');
  }
  if (!sameJson(oldRates, PROTOCOL.calibration.aggregate_rates_rps)
    || !sameJson(addedRates, PROTOCOL.calibration_amendments?.A1?.aggregate_rates_rps)) {
    fail('Historical original/A1 rate lists differ from their recorded Task 03 protocol.');
  }
  if (oldRates.length !== original.candidates?.length || addedRates.length !== amendmentA1.added_candidates?.length) {
    fail('Historical calibration result rate counts do not match their candidate evidence.');
  }
  return {
    original,
    amendmentA1,
    originalFile,
    a1File,
    previousCriteria: expectedPreviousCriteria(original, amendmentA1),
    candidateSources: [
      ...original.candidates.map((candidate) => ({
        candidate,
        sourceResultPath: 'calibration/result.json',
        sourceResultSha256: originalFile.sha256,
        expectedPhase: 'calibration',
      })),
      ...amendmentA1.added_candidates.map((candidate) => ({
        candidate,
        sourceResultPath: 'calibration/amendments/A1/result.json',
        sourceResultSha256: a1File.sha256,
        expectedPhase: 'calibration-amendment-A1',
      })),
    ],
  };
}

function validateFixture(outputDir) {
  const fixtureFile = readJsonFile(path.join(outputDir, 'workload-manifest.json'), 'Task 02 workload manifest');
  const fixture = fixtureFile.value;
  const expectedChecksum = PROTOCOL.fixture_reference.checksum;
  assertEqual(fixture.checksum, expectedChecksum, 'Task 02 workload checksum');
  assertEqual(fixture.window?.from, PROTOCOL.fixture_window.from, 'Task 02 fixture start');
  assertEqual(fixture.window?.to, PROTOCOL.fixture_window.to, 'Task 02 fixture end');
  assertEqual(fixture.counts?.users, 10000, 'Task 02 user count');
  assertEqual(fixture.counts?.lobbies, 1000, 'Task 02 lobby count');
  assertEqual(fixture.counts?.lobbyMembers, 10000, 'Task 02 lobby-member count');
  assertEqual(fixture.counts?.membersPerLobby, 10, 'Task 02 members per lobby');
  assertEqual(fixture.counts?.eventsPerUser, 50, 'Task 02 events per user');
  assertEqual(fixture.counts?.totalEvents, 500000, 'Task 02 event count');
  if (!Array.isArray(fixture.workload) || fixture.workload.length !== 1000) {
    fail('Task 02 workload must contain exactly 1,000 lobby mappings.');
  }
  const lobbyIds = new Set();
  for (const entry of fixture.workload) {
    if (!Number.isInteger(entry.lobbyId) || !Number.isInteger(entry.ownerId)
      || !Array.isArray(entry.memberIds) || entry.memberIds.length !== 10
      || !entry.memberIds.includes(entry.ownerId) || lobbyIds.has(entry.lobbyId)) {
      fail('Task 02 workload contains an invalid or duplicate lobby mapping.');
    }
    lobbyIds.add(entry.lobbyId);
  }
  return { fixture, sha256: fixtureFile.sha256 };
}

function percentile95(values) {
  if (values.length === 0) {
    fail('Measurement evidence has no endpoint response-duration observations.');
  }
  const sorted = [...values].sort((left, right) => left - right);
  const position = (sorted.length - 1) * 0.95;
  const lowerIndex = Math.floor(position);
  const upperIndex = Math.ceil(position);
  const fraction = position - lowerIndex;
  return sorted[lowerIndex] + ((sorted[upperIndex] - sorted[lowerIndex]) * fraction);
}

async function readRawMeasurement(rawPath) {
  const result = {
    endpoints: Object.fromEntries(ENDPOINTS.map((endpoint) => [endpoint, {
      counts: Object.fromEntries(COUNTERS.map((metric) => [metric, 0])),
      durations: [],
    }])),
    lines: 0,
  };
  const lines = readline.createInterface({
    input: createReadStream(rawPath, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });
  for await (const line of lines) {
    if (line.length === 0) {
      continue;
    }
    result.lines += 1;
    let point;
    try {
      point = JSON.parse(line);
    } catch (error) {
      fail('Malformed k6 raw evidence at line ' + result.lines + ': ' + error.message);
    }
    if (point.type !== 'Point' || point.data?.tags?.phase !== 'measurement') {
      continue;
    }
    const endpoint = point.data.tags.endpoint;
    if (!ENDPOINTS.includes(endpoint)) {
      continue;
    }
    const value = Number(point.data.value);
    if (!Number.isFinite(value)) {
      fail('Non-finite k6 measurement value at line ' + result.lines + '.');
    }
    if (point.metric === 'endpoint_response_duration_ms') {
      result.endpoints[endpoint].durations.push(value);
    } else if (COUNTERS.includes(point.metric)) {
      result.endpoints[endpoint].counts[point.metric] += value;
    }
  }
  if (result.lines === 0) {
    fail('k6 raw measurement evidence is empty.');
  }
  return result;
}

function validateRequestSequence(outputDir, manifestPath, fixture, manifest) {
  const sequencePath = path.join(path.dirname(manifestPath), 'request-sequence.json');
  const sequenceFile = readJsonFile(sequencePath, 'Run request sequence');
  const sequence = sequenceFile.value;
  const expectedRows = fixture.workload
    .map((entry) => ({ lobby_id: entry.lobbyId, user_id: entry.ownerId }))
    .sort((left, right) => left.lobby_id - right.lobby_id);
  const expectedHash = sha256(Buffer.from(JSON.stringify({
    window: fixture.window,
    workload: expectedRows,
  })));
  assertEqual(sequence.window?.from, fixture.window.from, 'Request sequence window start');
  assertEqual(sequence.window?.to, fixture.window.to, 'Request sequence window end');
  assertEqual(sequence.sha256, expectedHash, 'Request sequence content hash');
  assertEqual(manifest.request_sequence_sha256, expectedHash, 'Manifest request sequence hash');
  if (!sameJson(sequence.request_sequence, expectedRows)) {
    fail('Run request sequence differs from the validated Task 02 fixture.');
  }
  return {
    path: path.relative(outputDir, sequencePath).split(path.sep).join('/'),
    sha256: sequenceFile.sha256,
    canonical_sha256: expectedHash,
  };
}

function compareRecordedEndpoint(manifest, endpoint, rawCounts, p95) {
  const measurement = manifest.measurement_evidence;
  const recorded = measurement?.endpoints?.[endpoint];
  const summary = manifest.endpoints?.[endpoint];
  const counters = [
    ['request_attempts', 'attempted_requests'],
    ['request_successes', 'successful_requests'],
    ['request_failures', 'failed_requests'],
    ['auth_or_fixture_failures', 'auth_or_fixture_failures'],
    ['response_structure_failures', 'response_structure_failures'],
  ];
  for (const [rawKey, manifestKey] of counters) {
    assertClose(rawCounts[rawKey], recorded?.[manifestKey], endpoint + ' recorded ' + manifestKey);
    assertClose(rawCounts[rawKey], summary?.[manifestKey], endpoint + ' manifest ' + manifestKey);
  }
  assertEqual(rawCounts.request_attempts, rawCounts.request_successes + rawCounts.request_failures,
    endpoint + ' attempts/successes/failures');
  assertEqual(rawCounts.request_attempts, rawCounts.response_duration_samples,
    endpoint + ' response-duration sample count');
  assertClose(p95, recorded?.response_time_ms?.p95, endpoint + ' measured P95');
  assertClose(p95, summary?.response_time_ms?.p95, endpoint + ' top-level P95');
  assertEqual(summary?.arrival_schedule_sustained, true, endpoint + ' arrival schedule');
  return {
    attempted_requests: rawCounts.request_attempts,
    successful_requests: rawCounts.request_successes,
    failed_requests: rawCounts.request_failures,
    p95_ms: p95,
  };
}

function validateBoundaryPolicy(manifest, targetRps) {
  const policy = manifest.boundary_policy ?? {};
  if (!String(policy.cache_preparation).includes('120-second')) {
    fail('Run ' + manifest.run_id + ' does not record the approved 120-second warmup.');
  }
  if (!String(policy.drain).includes('4000ms') || !String(policy.drain).includes('5s gracefulStop')) {
    fail('Run ' + manifest.run_id + ' does not record the approved timeout and drain policy.');
  }
  assertEqual(manifest.run_kind, 'formal', 'Run kind for ' + manifest.run_id);
  assertEqual(manifest.state, 'S0', 'Architecture state for ' + manifest.run_id);
  assertEqual(manifest.state_commit_sha, PROTOCOL.architecture_states.S0.commit, 'S0 commit for ' + manifest.run_id);
  assertEqual(manifest.fixture_checksum, PROTOCOL.fixture_reference.checksum, 'Fixture checksum for ' + manifest.run_id);
  assertEqual(manifest.fixture_reference_checksum, PROTOCOL.fixture_reference.checksum,
    'Fixture reference checksum for ' + manifest.run_id);
  assertEqual(manifest.target_rps, targetRps, 'Target rate for ' + manifest.run_id);
  assertEqual(manifest.validity, 'valid', 'Run validity for ' + manifest.run_id);
  assertEqual(manifest.failure_classification, 'measured_architecture_outcome',
    'Failure classification for ' + manifest.run_id);
  for (const [containerName, resources] of [
    ['backend', manifest.backend_resources],
    ['PostgreSQL', manifest.database_resources],
  ]) {
    assertEqual(resources?.cpu_limit_cores, EXPECTED_CONTAINER.cpu_limit_cores, containerName + ' CPU limit');
    assertEqual(resources?.memory_limit_bytes, EXPECTED_CONTAINER.memory_limit_bytes, containerName + ' memory limit');
    assertEqual(resources?.running, true, containerName + ' container status');
    assertEqual(resources?.oom_killed, false, containerName + ' OOM status');
  }
  if (manifest.environment?.docker_desktop?.cpu_cores !== 10) {
    fail('Run ' + manifest.run_id + ' does not record the approved 10-core Docker allocation.');
  }
  assertEqual(manifest.dropped_iterations, 0, 'Dropped iterations for ' + manifest.run_id);
  assertEqual(manifest.scheduled_arrival_seconds, PROTOCOL.run_protocol.measurement_seconds,
    'Scheduled measurement seconds for ' + manifest.run_id);
  assertEqual(manifest.boundary_validation?.within_expected_drain_bound, true,
    'Measurement drain boundary for ' + manifest.run_id);
  const plan = manifest.arrival_rate_plan;
  assertEqual(plan?.aggregate_rps, targetRps, 'Aggregate arrival plan for ' + manifest.run_id);
  assertClose(plan?.endpoint_rps, targetRps / 2, 'Per-endpoint arrival plan for ' + manifest.run_id);
  assertEqual(manifest.generator_health?.schedule_sustained, true, 'Generator schedule for ' + manifest.run_id);
  assertEqual(manifest.generator_health?.dropped_iterations, 0, 'Generator dropped iterations for ' + manifest.run_id);
  assertEqual(manifest.generator_health?.vus?.allocated_max,
    PROTOCOL.run_protocol.max_vus_per_scenario * 2, 'Combined VU limit for ' + manifest.run_id);
  assertEqual(manifest.generator_health?.process_exit_code, 0, 'k6 exit code for ' + manifest.run_id);
}

export async function verifyCalibrationCandidate(outputDir, fixture, source) {
  const candidate = source.candidate;
  if (!Number.isInteger(candidate.target_rps) || typeof candidate.run_id !== 'string'
    || typeof candidate.evidence_path !== 'string' || candidate.validity !== 'valid') {
    fail('A historical candidate record is incomplete.');
  }
  const manifestPath = outputPath(outputDir, candidate.evidence_path, 'Candidate evidence path');
  const manifestFile = readJsonFile(manifestPath, 'Candidate run manifest');
  const manifest = manifestFile.value;
  assertEqual(manifest.run_id, candidate.run_id, 'Candidate run ID');
  assertEqual(manifest.phase, source.expectedPhase, 'Candidate phase for ' + candidate.run_id);
  validateBoundaryPolicy(manifest, candidate.target_rps);
  const sequence = validateRequestSequence(outputDir, manifestPath, fixture, manifest);

  const rawPath = outputPath(outputDir, manifest.measurement_evidence?.raw_path, 'Raw measurement evidence path');
  const summaryPath = outputPath(outputDir, manifest.measurement_evidence?.summary_path, 'Measurement summary path');
  const warmupRawPath = outputPath(outputDir, manifest.warmup_evidence?.raw_path, 'Warmup raw evidence path');
  const warmupSummaryPath = outputPath(outputDir, manifest.warmup_evidence?.summary_path, 'Warmup summary path');
  if (!fs.existsSync(warmupRawPath) || !fs.existsSync(warmupSummaryPath)) {
    fail('Warmup evidence is incomplete for ' + candidate.run_id + '.');
  }
  const rawFileHash = sha256(fs.readFileSync(rawPath));
  const summaryFile = readJsonFile(summaryPath, 'k6 measurement summary');
  const raw = await readRawMeasurement(rawPath);
  const expectedAttempts = candidate.target_rps * PROTOCOL.run_protocol.measurement_seconds;
  const expectedPerEndpoint = expectedAttempts / ENDPOINTS.length;
  if (!Number.isInteger(expectedAttempts) || !Number.isInteger(expectedPerEndpoint)) {
    fail('The approved duration cannot represent an exact 50/50 schedule for ' + candidate.target_rps + ' RPS.');
  }
  const endpointSummary = {};
  const verifiedP95 = {};
  let attempted = 0;
  let successful = 0;
  let failed = 0;
  let authFixtureFailures = 0;
  let responseStructureFailures = 0;
  for (const endpoint of ENDPOINTS) {
    const rawEndpoint = raw.endpoints[endpoint];
    const rawCounts = {
      ...rawEndpoint.counts,
      response_duration_samples: rawEndpoint.durations.length,
    };
    assertEqual(rawCounts.request_attempts, expectedPerEndpoint, endpoint + ' exact scheduled request count');
    assertEqual(manifest.generator_health.expected_requests_per_endpoint, expectedPerEndpoint,
      endpoint + ' expected generator count');
    assertEqual(manifest.generator_health.actual_requests_per_endpoint?.[endpoint], expectedPerEndpoint,
      endpoint + ' actual generator count');
    const p95 = percentile95(rawEndpoint.durations);
    const summaryKey = 'endpoint_response_duration_ms{endpoint:' + endpoint + ',phase:measurement}';
    assertClose(p95, summaryFile.value.metrics?.[summaryKey]?.values?.['p(95)'], endpoint + ' k6 summary P95');
    endpointSummary[endpoint] = compareRecordedEndpoint(manifest, endpoint, rawCounts, p95);
    verifiedP95[endpoint] = p95;
    attempted += rawCounts.request_attempts;
    successful += rawCounts.request_successes;
    failed += rawCounts.request_failures;
    authFixtureFailures += rawCounts.auth_or_fixture_failures;
    responseStructureFailures += rawCounts.response_structure_failures;
  }
  assertEqual(attempted, expectedAttempts, 'Aggregate exact request count for ' + candidate.run_id);
  assertEqual(manifest.attempted_requests, attempted, 'Manifest attempted requests for ' + candidate.run_id);
  assertEqual(manifest.successful_requests, successful, 'Manifest successful requests for ' + candidate.run_id);
  assertEqual(manifest.failed_requests, failed, 'Manifest failed requests for ' + candidate.run_id);
  assertEqual(manifest.completed_iterations, expectedAttempts, 'Completed iterations for ' + candidate.run_id);
  assertEqual(manifest.generator_health.k6_completed_iterations, expectedAttempts,
    'k6 completed iterations for ' + candidate.run_id);
  assertEqual(manifest.measurement_evidence.attempted_requests, attempted,
    'Measurement attempted requests for ' + candidate.run_id);
  assertEqual(manifest.measurement_evidence.successful_requests, successful,
    'Measurement successful requests for ' + candidate.run_id);
  assertEqual(manifest.measurement_evidence.failed_requests, failed,
    'Measurement failed requests for ' + candidate.run_id);
  assertEqual(authFixtureFailures, 0, 'Authentication/fixture failures for ' + candidate.run_id);
  assertEqual(manifest.http_auth_or_fixture_failures, authFixtureFailures,
    'Manifest authentication/fixture failures for ' + candidate.run_id);
  assertEqual(manifest.response_structure_failures, responseStructureFailures,
    'Response structure failures for ' + candidate.run_id);

  const failedRate = attempted === 0 ? NaN : (failed / attempted) * 100;
  assertClose(failedRate, manifest.failed_request_rate_pct, 'Manifest failed-request rate for ' + candidate.run_id);
  assertClose(failedRate, candidate.failed_request_rate_pct, 'Calibration failed-request rate for ' + candidate.run_id);
  const backendCpu = 100 * manifest.backend_cpu_delta_s
    / (manifest.backend_resources.cpu_limit_cores * manifest.cpu_counter_elapsed_seconds?.backend);
  const postgresCpu = 100 * manifest.db_cpu_delta_s
    / (manifest.database_resources.cpu_limit_cores * manifest.cpu_counter_elapsed_seconds?.postgres);
  assertClose(backendCpu, candidate.container_cpu_utilization_pct?.backend,
    'Historical backend CPU utilization for ' + candidate.run_id);
  assertClose(postgresCpu, candidate.container_cpu_utilization_pct?.postgres,
    'Historical PostgreSQL CPU utilization for ' + candidate.run_id);
  assertClose(verifiedP95.conflicts, candidate.endpoint_p95_ms?.conflicts,
    'Historical conflicts P95 for ' + candidate.run_id);
  assertClose(verifiedP95.free_slots, candidate.endpoint_p95_ms?.free_slots,
    'Historical free-slots P95 for ' + candidate.run_id);
  if (!/^[a-f0-9]{64}$/i.test(manifest.config_hash ?? '')) {
    fail('Historical Task 03 config hash is missing or malformed for ' + candidate.run_id + '.');
  }

  const measured = {
    ...candidate,
    attempted_requests: attempted,
    successful_requests: successful,
    failed_requests: failed,
    endpoint_p95_ms: candidate.endpoint_p95_ms,
    container_cpu_utilization_pct: candidate.container_cpu_utilization_pct,
    dropped_iterations: manifest.dropped_iterations,
    generator_schedule_sustained: manifest.generator_health.schedule_sustained,
  };
  const selection = evaluateA2Candidate(measured);
  return {
    ...measured,
    source_result_path: source.sourceResultPath,
    source_result_sha256: source.sourceResultSha256,
    state_commit_sha: manifest.state_commit_sha,
    fixture_checksum: manifest.fixture_checksum,
    historical_config_hash: manifest.config_hash,
    measurement_evidence: {
      manifest_sha256: manifestFile.sha256,
      raw_sha256: rawFileHash,
      summary_sha256: summaryFile.sha256,
      raw_point_lines: raw.lines,
      sequence_path: sequence.path,
      sequence_file_sha256: sequence.sha256,
      sequence_canonical_sha256: sequence.canonical_sha256,
      warmup_raw_sha256: sha256(fs.readFileSync(warmupRawPath)),
      warmup_summary_sha256: sha256(fs.readFileSync(warmupSummaryPath)),
      measurement_start_utc: manifest.measurement_start_utc,
      measurement_end_utc: manifest.measurement_end_utc,
      endpoint_counts: endpointSummary,
      verified_cpu_utilization_pct: {
        backend: backendCpu,
        postgres: postgresCpu,
      },
    },
    evidence_verified: true,
    a2_selection: selection,
  };
}

export function evaluateA2Candidate(candidate) {
  const failedCriteria = [];
  if (!Number.isFinite(candidate.failed_request_rate_pct)
    || candidate.failed_request_rate_pct > A2_CRITERIA.failed_request_rate_pct_max) {
    failedCriteria.push('failed_request_rate_pct');
  }
  if (!Number.isFinite(candidate.container_cpu_utilization_pct?.backend)
    || candidate.container_cpu_utilization_pct.backend > A2_CRITERIA.mean_container_cpu_utilization_pct_max) {
    failedCriteria.push('backend_cpu_utilization_pct');
  }
  if (!Number.isFinite(candidate.container_cpu_utilization_pct?.postgres)
    || candidate.container_cpu_utilization_pct.postgres > A2_CRITERIA.mean_container_cpu_utilization_pct_max) {
    failedCriteria.push('postgres_cpu_utilization_pct');
  }
  if (candidate.dropped_iterations !== A2_CRITERIA.dropped_iterations_max) {
    failedCriteria.push('dropped_iterations');
  }
  if (candidate.generator_schedule_sustained !== true) {
    failedCriteria.push('exact_sustained_arrival_schedule');
  }
  return { passes: failedCriteria.length === 0, failed_criteria: failedCriteria };
}

export function selectHighestA2Candidate(candidates) {
  return candidates
    .filter((candidate) => candidate.evidence_verified === true && candidate.a2_selection?.passes === true)
    .sort((left, right) => right.target_rps - left.target_rps)[0] ?? null;
}

export function verifyTask03FrozenContract({ frozen, result, resultBytes, fixtureChecksum, configHash }) {
  const expectedResultHash = sha256(resultBytes);
  const valid = result?.complete === true
    && frozen?.schema_version === 1
    && frozen?.selected_aggregate_rps === result?.selected_aggregate_rps
    && frozen?.source_result_sha256 === expectedResultHash
    && frozen?.fixture_reference_checksum === fixtureChecksum
    && result?.fixture_reference_checksum === fixtureChecksum
    && frozen?.config_hash === configHash;
  return {
    valid,
    source_result_sha256: expectedResultHash,
    validation_errors: valid ? [] : ['task03_frozen_config_contract_mismatch'],
  };
}

export function task04CalibrationSource(sourceResultPath) {
  if (sourceResultPath === 'calibration/result.json') {
    return 'original_calibration';
  }
  const amendment = /^calibration\/amendments\/(.+)\/result\.json$/i.exec(sourceResultPath ?? '');
  return amendment
    ? 'calibration_amendment_' + amendment[1].replaceAll('/', '_').toLowerCase()
    : 'unrecognized_calibration_result';
}

export function verifyTask04A2Compatibility({
  outputDir,
  frozen,
  result,
  resultBytes,
  fixtureChecksum,
  configHash,
}) {
  const source = task04CalibrationSource(frozen?.source_result_path);
  const sourcePath = outputPath(outputDir, frozen?.source_result_path, 'Frozen calibration source result path');
  const sourceResultHash = sha256(resultBytes);
  const sourcePathMatches = path.resolve(sourcePath)
    === path.resolve(outputDir, 'calibration', 'amendments', 'A2', 'result.json');
  const valid = source === 'calibration_amendment_a2'
    && sourcePathMatches
    && result?.phase === 'calibration_amendment'
    && String(result?.amendment).toLowerCase() === 'a2'
    && result?.complete === true
    && result?.state === 'S0'
    && result?.selected_aggregate_rps === frozen?.selected_aggregate_rps
    && frozen?.schema_version === 1
    && frozen?.source_result_sha256 === sourceResultHash
    && frozen?.fixture_reference_checksum === fixtureChecksum
    && result?.fixture_reference_checksum === fixtureChecksum
    && frozen?.config_hash === configHash;
  return {
    valid,
    recognized_source: source,
    source_result_sha256: sourceResultHash,
    validation_errors: valid ? [] : ['task04_a2_provenance_contract_mismatch'],
  };
}

function currentTask03ConfigHash(rate) {
  return computeConfigHash(rate, TASK03_HASH_PARAMETERS).toString('hex');
}

function implementationHashes() {
  const entryPath = path.join(HARNESS_DIR, 'scripts', 'reevaluate-calibration-a2.mjs');
  const libraryPath = fileURLToPath(import.meta.url);
  return {
    command_sha256: sha256(fs.readFileSync(entryPath)),
    evaluator_sha256: sha256(fs.readFileSync(libraryPath)),
  };
}

export async function reevaluateCalibrationA2({
  outputDir = OUTPUT_DIR,
  generatedAt = new Date(),
  dryRun = false,
} = {}) {
  const root = path.resolve(outputDir);
  const resultPath = path.join(root, 'calibration', 'amendments', 'A2', 'result.json');
  const frozenPath = path.join(root, 'calibration', 'frozen-config.json');
  if (fs.existsSync(resultPath)) {
    fail('A2 result already exists; refusing to overwrite it.');
  }
  if (fs.existsSync(frozenPath)) {
    fail('Frozen calibration already exists; refusing to overwrite it.');
  }
  const sources = validateSourceResults(root);
  const fixtureData = validateFixture(root);
  const candidates = [];
  for (const source of sources.candidateSources) {
    candidates.push(await verifyCalibrationCandidate(root, fixtureData.fixture, source));
  }
  candidates.sort((left, right) => left.target_rps - right.target_rps);
  const selected = selectHighestA2Candidate(candidates);
  const selectedRate = selected?.target_rps ?? null;
  const task03ConfigHash = selectedRate === null ? null : currentTask03ConfigHash(selectedRate);
  const result = {
    schema_version: 1,
    phase: 'calibration_amendment',
    amendment: 'A2',
    owner_approval: APPROVAL,
    protocol_amendment: 'Remove endpoint P95 limits from workload selection only; keep both P95 measurements recorded and keep architecture fitness bounds unchanged.',
    state: 'S0',
    fixture_reference_checksum: PROTOCOL.fixture_reference.checksum,
    original_result_path: 'calibration/result.json',
    original_result_sha256: sources.originalFile.sha256,
    a1_result_path: 'calibration/amendments/A1/result.json',
    a1_result_sha256: sources.a1File.sha256,
    previous_calibration_criteria: sources.previousCriteria,
    revised_calibration_criteria: A2_CRITERIA,
    historical_configuration_hashes: {
      preserved_verbatim_from_candidate_manifests: true,
      comparison: 'Per-run historical config hashes are preserved on each candidate. The frozen config hash uses the current Task 03 frozen-calibration contract and is recorded separately.',
      no_historical_hash_rewritten: true,
    },
    tested_rates_rps: candidates.map((candidate) => candidate.target_rps),
    original_candidates: candidates.filter((candidate) => candidate.source_result_path === 'calibration/result.json'),
    a1_added_candidates: candidates.filter((candidate) => candidate.source_result_path === 'calibration/amendments/A1/result.json'),
    candidates,
    complete: true,
    selected_aggregate_rps: selectedRate,
    task03_config_hash: task03ConfigHash,
    decision: selectedRate === null ? 'no_candidate_passed' : 'highest_verified_passing_rate',
    decision_rationale: selectedRate === null
      ? 'All eleven historical candidate measurements were verified, but none passed the revised workload-selection criteria.'
      : 'Selected the highest rate among all eleven verified candidates that passed A2 workload-selection criteria. Endpoint P95 values remain recorded but do not determine calibration selection.',
    measurements_performed: false,
    new_measurement_count: 0,
    source_evidence_read_only: true,
    fixture_manifest_sha256: fixtureData.sha256,
    implementation: implementationHashes(),
    generated_at_utc: generatedAt.toISOString(),
  };
  const resultBytes = Buffer.from(JSON.stringify(result, null, 2) + '\n');
  if (dryRun) {
    return {
      result,
      result_path: resultPath,
      frozen_path: selectedRate === null ? null : frozenPath,
      dry_run: true,
    };
  }
  fs.mkdirSync(path.dirname(resultPath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(resultPath, resultBytes, { flag: 'wx', mode: 0o600 });

  if (selectedRate === null) {
    return { result, result_path: resultPath, frozen_path: null };
  }
  const frozen = {
    schema_version: 1,
    selected_aggregate_rps: selectedRate,
    source_result_path: 'calibration/amendments/A2/result.json',
    source_result_sha256: sha256(resultBytes),
    fixture_reference_checksum: PROTOCOL.fixture_reference.checksum,
    config_hash: task03ConfigHash,
    frozen_at_utc: generatedAt.toISOString(),
    note: 'Selected from verified historical candidates under A2 workload-selection criteria; this rate is not a maximum-capacity claim.',
  };
  fs.writeFileSync(frozenPath, JSON.stringify(frozen, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  const verification = verifyTask03FrozenContract({
    frozen,
    result,
    resultBytes,
    fixtureChecksum: PROTOCOL.fixture_reference.checksum,
    configHash: currentTask03ConfigHash(selectedRate),
  });
  const task04 = verifyTask04A2Compatibility({
    outputDir: root,
    frozen,
    result,
    resultBytes,
    fixtureChecksum: PROTOCOL.fixture_reference.checksum,
    configHash: currentTask03ConfigHash(selectedRate),
  });
  if (!verification.valid || !task04.valid) {
    fail('Generated A2 artifacts do not satisfy the Task 03/Task 04 provenance contracts.');
  }
  return {
    result,
    result_path: resultPath,
    frozen_path: frozenPath,
    frozen,
    task03_frozen_contract: verification,
    task04_provenance_contract: task04,
  };
}

export function verifyFrozenA2(outputDir = OUTPUT_DIR) {
  const root = path.resolve(outputDir);
  const frozenPath = path.join(root, 'calibration', 'frozen-config.json');
  const frozenFile = readJsonFile(frozenPath, 'Frozen calibration configuration');
  const frozen = frozenFile.value;
  const resultPath = outputPath(root, frozen.source_result_path, 'Frozen calibration source result path');
  const resultFile = readJsonFile(resultPath, 'Frozen calibration source result');
  const rate = frozen.selected_aggregate_rps;
  const configHash = Number.isInteger(rate) ? currentTask03ConfigHash(rate) : null;
  const task03 = verifyTask03FrozenContract({
    frozen,
    result: resultFile.value,
    resultBytes: resultFile.bytes,
    fixtureChecksum: PROTOCOL.fixture_reference.checksum,
    configHash,
  });
  const task04 = verifyTask04A2Compatibility({
    outputDir: root,
    frozen,
    result: resultFile.value,
    resultBytes: resultFile.bytes,
    fixtureChecksum: PROTOCOL.fixture_reference.checksum,
    configHash,
  });
  if (!task03.valid || !task04.valid) {
    fail('Frozen A2 artifacts failed verification: '
      + [...task03.validation_errors, ...task04.validation_errors].join(', '));
  }
  return {
    verified: true,
    selected_aggregate_rps: rate,
    source_result_sha256: resultFile.sha256,
    config_hash: configHash,
    task03_frozen_contract: task03,
    task04_provenance_contract: task04,
  };
}
