import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { computeConfigHash, HARNESS_DIR, PROTOCOL } from './task03-config.mjs';
import { scenarioArrivalPlan, scenarioStartOffsetMs } from './calibration.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENDPOINTS = ['conflicts', 'free_slots'];
const COUNTER_NAMES = [
  'request_attempts',
  'request_successes',
  'request_failures',
  'auth_or_fixture_failures',
  'response_structure_failures',
];
const METRIC_TO_ENDPOINT_FIELD = {
  request_attempts: 'attempted_requests',
  request_successes: 'successful_requests',
  request_failures: 'failed_requests',
  auth_or_fixture_failures: 'auth_or_fixture_failures',
  response_structure_failures: 'response_structure_failures',
};

function emptyEndpointEvidence() {
  return {
    counters: Object.fromEntries(COUNTER_NAMES.map((name) => [name, { available: false, invalid: false, value: 0 }])),
    latency_sample_count: 0,
    http_duration_sample_count: 0,
    timeout_count: 0,
    network_error_count: 0,
    http_status_counts: {},
    http_error_code_counts: {},
    malformed_line_count: 0,
  };
}

export function createRawEvidenceAccumulator() {
  return {
    endpoints: Object.fromEntries(ENDPOINTS.map((endpoint) => [endpoint, emptyEndpointEvidence()])),
    known_metrics: new Set(),
    malformed_line_count: 0,
    ignored_point_count: 0,
    dropped_iterations: { available: false, invalid: false, value: 0 },
  };
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function countByKey(target, key) {
  target[key] = (target[key] ?? 0) + 1;
}

export function aggregateRawK6Point(evidence, point, phase) {
  if (!point || typeof point !== 'object') {
    evidence.malformed_line_count += 1;
    return;
  }
  if (point.type === 'Metric') {
    if (typeof point.metric === 'string') {
      evidence.known_metrics.add(point.metric);
    }
    return;
  }
  if (point.type !== 'Point') {
    evidence.ignored_point_count += 1;
    return;
  }

  const tags = point.data?.tags ?? {};
  if (point.metric === 'dropped_iterations' && tags.phase === phase) {
    const dropped = finiteNumber(point.data?.value);
    if (dropped === null || dropped < 0) {
      evidence.dropped_iterations.invalid = true;
    } else {
      evidence.dropped_iterations.available = true;
      evidence.dropped_iterations.value += dropped;
    }
    return;
  }
  const endpoint = tags.endpoint;
  if (tags.phase !== phase || !ENDPOINTS.includes(endpoint)) {
    evidence.ignored_point_count += 1;
    return;
  }
  const endpointEvidence = evidence.endpoints[endpoint];
  const value = finiteNumber(point.data?.value);
  if (point.metric === 'endpoint_response_duration_ms') {
    if (value !== null && value >= 0) {
      endpointEvidence.latency_sample_count += 1;
    }
    return;
  }
  if (point.metric === 'http_req_duration') {
    if (value !== null && value >= 0) {
      endpointEvidence.http_duration_sample_count += 1;
    }
    const status = String(tags.status ?? 'missing');
    countByKey(endpointEvidence.http_status_counts, status);
    const errorCode = String(tags.error_code ?? 'none');
    if (errorCode !== 'none') {
      countByKey(endpointEvidence.http_error_code_counts, errorCode);
    }
    const errorText = String(tags.error ?? '');
    if (status === '0') {
      endpointEvidence.network_error_count += 1;
    }
    if (errorCode === '1050' || /timeout|timed out|deadline exceeded/i.test(errorText)) {
      endpointEvidence.timeout_count += 1;
    }
    return;
  }
  if (!COUNTER_NAMES.includes(point.metric)) {
    return;
  }
  if (value === null || value < 0) {
    endpointEvidence.counters[point.metric].available = false;
    endpointEvidence.counters[point.metric].invalid = true;
    return;
  }
  endpointEvidence.counters[point.metric].available = true;
  endpointEvidence.counters[point.metric].value += value;
}

export function parseRawK6Text(text, phase = 'measurement') {
  const evidence = createRawEvidenceAccumulator();
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) {
      continue;
    }
    try {
      aggregateRawK6Point(evidence, JSON.parse(line), phase);
    } catch {
      evidence.malformed_line_count += 1;
    }
  }
  return evidence;
}

export async function readRawK6File(filePath, phase = 'measurement') {
  const evidence = createRawEvidenceAccumulator();
  const input = fs.createReadStream(filePath, { encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) {
      continue;
    }
    try {
      aggregateRawK6Point(evidence, JSON.parse(line), phase);
    } catch {
      evidence.malformed_line_count += 1;
    }
  }
  return evidence;
}

export function extractK6P95(summary, endpoint, phase = 'measurement') {
  const metricName = Object.keys(summary?.metrics ?? {}).find((name) => name.startsWith('endpoint_response_duration_ms{')
    && name.includes(`endpoint:${endpoint}`)
    && name.includes(`phase:${phase}`));
  const values = metricName ? summary.metrics[metricName]?.values : null;
  const p95 = finiteNumber(values?.['p(95)']);
  return p95 !== null && p95 >= 0 ? p95 : null;
}

function phaseName(phase) {
  const amendment = /^calibration-amendment-(.+)$/i.exec(phase ?? '');
  if (amendment) {
    return `calibration_amendment_${amendment[1].toLowerCase()}`;
  }
  if (phase === 'calibration_amendment') {
    return 'calibration_amendment';
  }
  return phase;
}

function phaseRunKind(manifest) {
  if (manifest.run_kind) {
    return manifest.run_kind;
  }
  if (manifest.phase === 'smoke') {
    return 'smoke';
  }
  if (manifest.phase === 'diagnostic') {
    return 'diagnostic';
  }
  return 'formal';
}

function expectedRunConfigHash(manifest) {
  if (!Number.isInteger(manifest.target_rps) || manifest.target_rps < 1) {
    return null;
  }
  const runKind = phaseRunKind(manifest);
  const durations = runKind === 'smoke' ? {
    warmup: PROTOCOL.smoke.warmup_seconds,
    measurement: PROTOCOL.smoke.measurement_seconds,
    timeout: PROTOCOL.smoke.request_timeout_ms,
    drain: PROTOCOL.smoke.graceful_drain_seconds,
  } : {
    warmup: PROTOCOL.run_protocol.warmup_seconds,
    measurement: PROTOCOL.run_protocol.measurement_seconds,
    timeout: PROTOCOL.run_protocol.http_timeout_ms,
    drain: PROTOCOL.run_protocol.graceful_drain_seconds,
  };
  return computeConfigHash(manifest.target_rps, {
    run_kind: runKind,
    warmup_seconds: durations.warmup,
    measurement_seconds: durations.measurement,
    request_timeout_ms: durations.timeout,
    graceful_drain_seconds: durations.drain,
  }).toString('hex');
}

function expectedState(state) {
  return PROTOCOL.architecture_states[state] ?? null;
}

function sameNumber(first, second, tolerance = 1e-6) {
  return finiteNumber(first) !== null && finiteNumber(second) !== null
    && Math.abs(first - second) <= tolerance;
}

function requireNumber(value, label, errors) {
  const number = finiteNumber(value);
  if (number === null || number < 0) {
    errors.push(`${label}_missing_or_invalid`);
  }
  return number;
}

function compareApprovedNumber(actual, expected, label, errors) {
  if (!sameNumber(actual, expected, 1e-9)) {
    errors.push(`${label}_missing_or_mismatched`);
  }
}

function validateApprovedResources(manifest, errors) {
  const configuredResources = [
    ['backend', manifest.backend_resources, manifest.cpu_counter_boundaries?.backend, PROTOCOL.resources.backend],
    ['database', manifest.database_resources, manifest.cpu_counter_boundaries?.postgres, PROTOCOL.resources.postgres],
  ];
  for (const [component, resource, boundary, expected] of configuredResources) {
    compareApprovedNumber(resource?.cpu_limit_cores, expected.cpu_cores, `${component}_cpu_limit`, errors);
    compareApprovedNumber(resource?.memory_limit_bytes, expected.memory_bytes, `${component}_memory_limit`, errors);
    compareApprovedNumber(boundary?.allocated_cpu_cores, expected.cpu_cores, `${component}_cpu_boundary_allocation`, errors);
  }

  const dockerDesktop = manifest.environment?.docker_desktop;
  compareApprovedNumber(dockerDesktop?.cpu_cores, PROTOCOL.resources.docker_desktop.cpu_cores,
    'docker_desktop_cpu_allocation', errors);
  compareApprovedNumber(dockerDesktop?.memory_bytes, PROTOCOL.resources.docker_desktop.memory_bytes,
    'docker_desktop_memory_allocation', errors);

  const host = manifest.environment?.host;
  if (host?.chip !== 'Apple M1 Pro') {
    errors.push('host_chip_missing_or_mismatched');
  }
  compareApprovedNumber(host?.logical_cpu_cores, PROTOCOL.resources.host.cpu_cores, 'host_cpu_count', errors);
  compareApprovedNumber(host?.physical_memory_bytes, PROTOCOL.resources.host.memory_bytes, 'host_memory', errors);
}

function validateRequestSequence(manifest, manifestPath, errors) {
  if (!manifestPath) {
    return { status: 'not_checked_without_manifest_path', path: null, recomputed_sha256: null };
  }
  const sequencePath = path.join(path.dirname(manifestPath), 'request-sequence.json');
  if (!fs.existsSync(sequencePath)) {
    errors.push('request_sequence_file_missing');
    return { status: 'missing', path: sequencePath, recomputed_sha256: null };
  }
  let sequenceDocument;
  try {
    sequenceDocument = JSON.parse(fs.readFileSync(sequencePath, 'utf8'));
  } catch {
    errors.push('request_sequence_json_invalid');
    return { status: 'invalid_json', path: sequencePath, recomputed_sha256: null };
  }

  const sequence = sequenceDocument.request_sequence;
  if (!Array.isArray(sequence) || sequence.length === 0
    || sequence.some((item) => !Number.isInteger(item.lobby_id) || !Number.isInteger(item.user_id))) {
    errors.push('request_sequence_invalid');
    return { status: 'invalid', path: sequencePath, recomputed_sha256: null };
  }
  const sorted = [...sequence].sort((left, right) => left.lobby_id - right.lobby_id);
  let sequenceValid = true;
  if (stableJson(sequenceDocument.window) !== stableJson(PROTOCOL.fixture_window)) {
    errors.push('request_sequence_window_mismatch');
    sequenceValid = false;
  }
  if (sequence.some((item, index) => item.lobby_id !== sorted[index].lobby_id)
    || new Set(sequence.map((item) => item.lobby_id)).size !== sequence.length) {
    errors.push('request_sequence_order_or_lobby_identity_invalid');
    sequenceValid = false;
  }
  const recomputedHash = sha256Text(JSON.stringify({ window: sequenceDocument.window, workload: sequence }));
  if (sequenceDocument.sha256 !== manifest.request_sequence_sha256
    || recomputedHash !== manifest.request_sequence_sha256) {
    errors.push('request_sequence_hash_mismatch');
    sequenceValid = false;
  }
  return {
    status: sequenceValid ? 'verified' : 'invalid',
    path: sequencePath,
    recomputed_sha256: recomputedHash,
  };
}

function counterValue(endpointEvidence, metric, errors, endpoint, manifestValue, measurementEvidenceValue, inferredZeroMetrics) {
  const counter = endpointEvidence.counters[metric];
  if (counter?.invalid) {
    errors.push(`${endpoint}_${metric}_counter_invalid`);
    return null;
  }
  if (!counter?.available) {
    if (manifestValue === 0 && measurementEvidenceValue === 0) {
      inferredZeroMetrics.push(metric);
      return 0;
    }
    errors.push(`${endpoint}_${metric}_counter_missing`);
    return null;
  }
  if (!Number.isInteger(counter.value)) {
    errors.push(`${endpoint}_${metric}_counter_not_integer`);
  }
  return counter.value;
}

function validateCpuBoundary(manifest, errors) {
  const boundaries = manifest.cpu_counter_boundaries;
  if (!boundaries || !boundaries.backend || !boundaries.postgres) {
    errors.push('cpu_counter_boundaries_missing');
    return { backendSeconds: null, databaseSeconds: null, startSkewMs: null, endSkewMs: null };
  }

  const requestTimeline = manifest.measurement_evidence?.request_timeline ?? {};
  const requestIntervals = [];
  for (const endpoint of ENDPOINTS) {
    const attempts = manifest.endpoints?.[endpoint]?.attempted_requests;
    const interval = requestTimeline[endpoint];
    if (!Number.isSafeInteger(attempts) || !interval || interval.count !== attempts) {
      errors.push(`${endpoint}_measurement_request_timeline_count_mismatch`);
      continue;
    }
    if (attempts === 0) {
      continue;
    }
    const first = Date.parse(interval.first_utc ?? '');
    const last = Date.parse(interval.last_utc ?? '');
    if (!Number.isFinite(first) || !Number.isFinite(last) || last < first) {
      errors.push(`${endpoint}_measurement_request_timeline_invalid`);
      continue;
    }
    requestIntervals.push({ first, last });
  }
  const firstRequestMs = requestIntervals.length > 0 ? Math.min(...requestIntervals.map((item) => item.first)) : null;
  const lastRequestMs = requestIntervals.length > 0 ? Math.max(...requestIntervals.map((item) => item.last)) : null;
  const manifestAttempts = finiteNumber(manifest.attempted_requests);
  if (manifestAttempts !== null && manifestAttempts > 0 && requestIntervals.length === 0) {
    errors.push('measurement_request_timeline_missing_or_invalid');
  }

  const componentSeconds = {};
  for (const [component, resourceName, manifestDeltaName] of [
    ['backend', 'backend_resources', 'backend_cpu_delta_s'],
    ['postgres', 'database_resources', 'db_cpu_delta_s'],
  ]) {
    const boundary = boundaries[component];
    const startNs = requireNumber(boundary.start?.counter_ns, `${component}_cpu_start_counter_ns`, errors);
    const endNs = requireNumber(boundary.end?.counter_ns, `${component}_cpu_end_counter_ns`, errors);
    if (startNs !== null && !Number.isSafeInteger(startNs)) {
      errors.push(`${component}_cpu_start_counter_ns_not_integer`);
    }
    if (endNs !== null && !Number.isSafeInteger(endNs)) {
      errors.push(`${component}_cpu_end_counter_ns_not_integer`);
    }
    const startMs = Date.parse(boundary.start?.read_at_utc ?? '');
    const endMs = Date.parse(boundary.end?.read_at_utc ?? '');
    const resource = manifest[resourceName];
    if (!resource?.id || resource.id !== boundary.container_id) {
      errors.push(`${component}_container_identity_mismatch`);
    }
    if (!boundary.image_id || boundary.image_id !== resource?.image_id) {
      errors.push(`${component}_container_image_id_mismatch`);
    }
    if (!boundary.image_reference || boundary.image_reference !== resource?.image_reference) {
      errors.push(`${component}_container_image_reference_mismatch`);
    }
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
      errors.push(`${component}_cpu_counter_timestamps_invalid`);
    }
    if (firstRequestMs !== null && Number.isFinite(startMs) && startMs > firstRequestMs) {
      errors.push(`${component}_cpu_window_starts_after_first_http_attempt`);
    }
    if (lastRequestMs !== null && Number.isFinite(endMs) && endMs < lastRequestMs) {
      errors.push(`${component}_cpu_window_ends_before_last_http_attempt`);
    }
    if (startNs !== null && endNs !== null && endNs < startNs) {
      errors.push(`${component}_cpu_counter_decreased`);
    }
    const deltaFromCounter = startNs === null || endNs === null ? null : (endNs - startNs) / 1_000_000_000;
    const delta = requireNumber(boundary.delta_cpu_seconds, `${component}_cpu_delta_seconds`, errors);
    if (deltaFromCounter !== null && delta !== null && !sameNumber(deltaFromCounter, delta, 1e-6)) {
      errors.push(`${component}_cpu_delta_conversion_mismatch`);
    }
    const runDelta = finiteNumber(manifest[manifestDeltaName]);
    if (runDelta === null || (delta !== null && !sameNumber(runDelta, delta, 1e-6))) {
      errors.push(`${component}_cpu_manifest_delta_mismatch`);
    }
    const elapsedFromTimestamps = Number.isFinite(startMs) && Number.isFinite(endMs)
      ? (endMs - startMs) / 1000
      : null;
    const elapsed = finiteNumber(boundary.elapsed_seconds);
    if (elapsedFromTimestamps !== null && (elapsed === null || !sameNumber(elapsedFromTimestamps, elapsed, 0.002))) {
      errors.push(`${component}_cpu_elapsed_boundary_mismatch`);
    }
    const runElapsed = finiteNumber(manifest.cpu_counter_elapsed_seconds?.[component === 'backend' ? 'backend' : 'postgres']);
    if (runElapsed !== null && delta !== null && elapsed !== null && !sameNumber(runElapsed, elapsed, 0.002)) {
      errors.push(`${component}_cpu_manifest_elapsed_mismatch`);
    }
    const allocatedCores = finiteNumber(boundary.allocated_cpu_cores);
    const reportedUtilization = finiteNumber(boundary.mean_utilization_pct);
    const calculatedUtilization = deltaFromCounter !== null && elapsed !== null && allocatedCores > 0
      ? 100 * deltaFromCounter / (allocatedCores * elapsed)
      : null;
    if (calculatedUtilization === null || reportedUtilization === null
      || !sameNumber(calculatedUtilization, reportedUtilization, 1e-4)) {
      errors.push(`${component}_cpu_utilization_conversion_mismatch`);
    }
    componentSeconds[component] = deltaFromCounter;
  }

  const startTimes = ['backend', 'postgres'].map((name) => Date.parse(boundaries[name].start?.read_at_utc ?? ''));
  const endTimes = ['backend', 'postgres'].map((name) => Date.parse(boundaries[name].end?.read_at_utc ?? ''));
  const startSkewMs = startTimes.every(Number.isFinite) ? Math.max(...startTimes) - Math.min(...startTimes) : null;
  const endSkewMs = endTimes.every(Number.isFinite) ? Math.max(...endTimes) - Math.min(...endTimes) : null;
  if (manifest.boundary_validation?.within_expected_drain_bound !== true) {
    errors.push('cpu_counter_window_boundary_policy_invalid');
  }
  return {
    backendSeconds: componentSeconds.backend ?? null,
    databaseSeconds: componentSeconds.postgres ?? null,
    startSkewMs,
    endSkewMs,
  };
}

function compareManifestCount(manifestValue, rawValue, name, errors) {
  if (!Number.isSafeInteger(manifestValue) || manifestValue !== rawValue) {
    errors.push(`${name}_raw_manifest_count_mismatch`);
  }
}

function normalizeEndpoint(manifest, endpoint, rawEvidence, summary, errors) {
  const endpointEvidence = rawEvidence.endpoints[endpoint];
  const manifestEndpoint = manifest.endpoints?.[endpoint];
  const inferredZeroMetrics = [];
  const counts = {};
  for (const counterName of COUNTER_NAMES) {
    const field = METRIC_TO_ENDPOINT_FIELD[counterName];
    const rawValue = counterValue(
      endpointEvidence,
      counterName,
      errors,
      endpoint,
      manifestEndpoint?.[field],
      manifest.measurement_evidence?.endpoints?.[endpoint]?.[field],
      inferredZeroMetrics,
    );
    counts[field] = rawValue;
    compareManifestCount(manifestEndpoint?.[field], rawValue, `${endpoint}_${field}`, errors);
    compareManifestCount(manifest.measurement_evidence?.endpoints?.[endpoint]?.[field], rawValue,
      `${endpoint}_measurement_evidence_${field}`, errors);
  }

  const attempts = counts.attempted_requests;
  const successes = counts.successful_requests;
  const failures = counts.failed_requests;
  if (attempts !== null && successes !== null && failures !== null && attempts !== successes + failures) {
    errors.push(`${endpoint}_attempt_success_failure_counters_do_not_reconcile`);
  }
  const p95 = extractK6P95(summary, endpoint, 'measurement');
  const latencyCount = endpointEvidence.latency_sample_count;
  if (attempts !== null && latencyCount !== attempts) {
    errors.push(`${endpoint}_latency_sample_count_mismatch`);
  }
  if (endpointEvidence.http_duration_sample_count !== (attempts ?? 0)) {
    errors.push(`${endpoint}_http_duration_sample_count_mismatch`);
  }
  const manifestTrend = manifestEndpoint?.response_time_ms;
  if (manifestTrend) {
    const manifestLatencyCount = finiteNumber(manifestTrend.count);
    if (manifestLatencyCount === null || latencyCount !== manifestLatencyCount) {
      errors.push(`${endpoint}_manifest_latency_count_mismatch`);
    }
  }
  if (latencyCount > 0 && p95 === null) {
    errors.push(`${endpoint}_k6_p95_missing`);
  }
  if (manifestTrend && Object.hasOwn(manifestTrend, 'p95')) {
    const bothUnavailableWithoutSamples = p95 === null && manifestTrend.p95 === null && latencyCount === 0;
    if (!bothUnavailableWithoutSamples && !sameNumber(p95, manifestTrend.p95)) {
      errors.push(`${endpoint}_k6_p95_manifest_mismatch`);
    }
  }

  return {
    ...counts,
    zero_count_counters_confirmed_by_manifest: inferredZeroMetrics,
    p95_ms: latencyCount > 0 ? p95 : null,
    latency_sample_count: latencyCount,
    missing_latency_samples: attempts === null ? null : Math.max(0, attempts - latencyCount),
    timeout_count: endpointEvidence.timeout_count,
    network_error_count: endpointEvidence.network_error_count,
    http_status_counts: endpointEvidence.http_status_counts,
    http_error_code_counts: endpointEvidence.http_error_code_counts,
    observed_rps: finiteNumber(manifestEndpoint?.observed_rps),
    expected_attempts: finiteNumber(manifestEndpoint?.expected_attempts),
  };
}

function validateStateAndFixture(manifest, errors) {
  const amendmentPhase = /^calibration-amendment-.+$/i.test(manifest.phase ?? '');
  const acceptedPhases = ['calibration', 'calibration_amendment', 'diagnostic', 'smoke', 'pilot', 'main'];
  if (!acceptedPhases.includes(manifest.phase) && !amendmentPhase) {
    errors.push('run_phase_missing_or_unknown');
  }
  if (!Number.isInteger(manifest.target_rps) || manifest.target_rps < 1) {
    errors.push('target_rps_missing_or_invalid');
  }
  const phase = phaseName(manifest.phase);
  const expectedRunKind = phase === 'smoke' ? 'smoke' : phase === 'diagnostic' ? 'diagnostic' : 'formal';
  if (phaseRunKind(manifest) !== expectedRunKind) {
    errors.push('run_kind_does_not_match_task03_phase');
  }
  const measurementStart = Date.parse(manifest.measurement_start_utc ?? '');
  const measurementEnd = Date.parse(manifest.measurement_end_utc ?? '');
  if (!Number.isFinite(measurementStart) || !Number.isFinite(measurementEnd) || measurementEnd <= measurementStart) {
    errors.push('measurement_timestamps_missing_or_invalid');
  }

  const state = expectedState(manifest.state);
  if (!state) {
    errors.push('architecture_state_unknown');
  } else {
    if (manifest.state_commit_sha !== state.commit) {
      errors.push('architecture_state_commit_mismatch');
    }
    if (manifest.backend_image_reference !== state.image) {
      errors.push('architecture_state_image_reference_mismatch');
    }
    if (manifest.backend_resources?.image_reference !== state.image) {
      errors.push('backend_container_image_reference_mismatch');
    }
    if (!manifest.backend_image_id || manifest.backend_image_id !== manifest.backend_resources?.image_id) {
      errors.push('backend_image_identity_mismatch');
    }
  }
  if (manifest.database_resources?.image_reference !== PROTOCOL.runtime.database_image) {
    errors.push('database_image_reference_mismatch');
  }

  const fixture = PROTOCOL.fixture_reference?.checksum;
  if (!fixture || manifest.fixture_checksum !== fixture || manifest.fixture_reference_checksum !== fixture) {
    errors.push('fixture_checksum_mismatch');
  }
  if (typeof manifest.config_hash !== 'string' || !/^[a-f0-9]{64}$/i.test(manifest.config_hash)) {
    errors.push('config_hash_missing_or_invalid');
  }
  if (typeof manifest.request_sequence_sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(manifest.request_sequence_sha256)) {
    errors.push('request_sequence_hash_missing_or_invalid');
  }
  if (typeof manifest.run_slot !== 'string' || manifest.run_slot.length === 0) {
    errors.push('run_slot_missing_or_invalid');
  }
  if (!Number.isSafeInteger(manifest.attempt) || manifest.attempt < 1) {
    errors.push('run_attempt_missing_or_invalid');
  }
  if (manifest.repeat_reason !== null && manifest.repeat_reason !== undefined
    && typeof manifest.repeat_reason !== 'string') {
    errors.push('run_repeat_reason_invalid');
  }
  if (manifest.phase === 'pilot'
    && !new RegExp(`^pilot-S0-(0[1-${PROTOCOL.run_protocol.pilot_runs_per_state}])$`).test(manifest.run_slot ?? '')) {
    errors.push('pilot_run_slot_not_in_task03_plan');
  }
  if (manifest.phase === 'main') {
    const mainSlot = /^main-(S[0-3])-(\d{2})$/.exec(manifest.run_slot ?? '');
    if (!mainSlot || mainSlot[1] !== manifest.state
      || Number(mainSlot[2]) < 1
      || Number(mainSlot[2]) > PROTOCOL.run_protocol.main_runs_per_state) {
      errors.push('main_run_slot_not_in_task03_plan');
    }
  }
}

function validateRunCounters(manifest, endpoints, errors) {
  const sumCounts = (field) => ENDPOINTS.every((endpoint) => Number.isFinite(endpoints[endpoint][field]))
    ? ENDPOINTS.reduce((total, endpoint) => total + endpoints[endpoint][field], 0)
    : null;
  const attempted = sumCounts('attempted_requests');
  const successful = sumCounts('successful_requests');
  const failed = sumCounts('failed_requests');
  compareManifestCount(manifest.attempted_requests, attempted, 'run_attempted_requests', errors);
  compareManifestCount(manifest.successful_requests, successful, 'run_successful_requests', errors);
  compareManifestCount(manifest.failed_requests, failed, 'run_failed_requests', errors);
  if (attempted !== null && successful !== null && failed !== null && attempted !== successful + failed) {
    errors.push('run_attempt_success_failure_counters_do_not_reconcile');
  }
  const expectedFailureRate = attempted > 0 ? failed / attempted * 100 : null;
  if (expectedFailureRate !== null && !sameNumber(expectedFailureRate, manifest.failed_request_rate_pct, 1e-9)) {
    errors.push('run_failure_percentage_mismatch');
  }
  if (expectedFailureRate === null && manifest.failed_request_rate_pct !== null) {
    errors.push('run_failure_percentage_should_be_null');
  }
  return { attempted, successful, failed, failedRatePct: expectedFailureRate };
}

function approvedMeasurementSeconds(manifest) {
  return phaseRunKind(manifest) === 'smoke'
    ? PROTOCOL.smoke.measurement_seconds
    : PROTOCOL.run_protocol.measurement_seconds;
}

function validateApprovedAggregateRate(manifest, phase, targetRps, errors) {
  let approvedRates = null;
  const amendmentPhase = typeof phase === 'string' && phase.startsWith('calibration_amendment_');
  if (phase === 'calibration') {
    approvedRates = PROTOCOL.calibration.aggregate_rates_rps;
  } else if (amendmentPhase) {
    const amendmentId = phase.slice('calibration_amendment_'.length);
    const amendmentKey = Object.keys(PROTOCOL.calibration_amendments ?? {})
      .find((key) => key.toLowerCase() === amendmentId);
    approvedRates = amendmentKey ? PROTOCOL.calibration_amendments[amendmentKey].aggregate_rates_rps : null;
  } else if (phase === 'smoke') {
    approvedRates = [PROTOCOL.smoke.aggregate_rate_rps];
  }
  if (approvedRates && !approvedRates.includes(targetRps)) {
    errors.push(`${phase}_aggregate_rps_not_approved_by_task03`);
  } else if ((phase === 'calibration_amendment' || amendmentPhase) && !approvedRates) {
    errors.push('calibration_amendment_rate_set_missing_or_unknown');
  }
  if (manifest.phase === 'calibration-amendment-A1' && !approvedRates) {
    errors.push('calibration_amendment_rate_set_missing_or_unknown');
  }
}

function validateWorkloadSchedule(manifest, endpoints, totals, rawEvidence, errors) {
  const phase = phaseName(manifest.phase);
  const targetRps = finiteNumber(manifest.target_rps);
  validateApprovedAggregateRate(manifest, phase, targetRps, errors);
  const scheduledSeconds = finiteNumber(manifest.scheduled_arrival_seconds);
  const expectedSeconds = approvedMeasurementSeconds(manifest);
  if (scheduledSeconds === null || !sameNumber(scheduledSeconds, expectedSeconds, 1e-9)) {
    errors.push('scheduled_arrival_duration_missing_or_mismatched');
  }

  let expectedPerEndpoint = null;
  let arrivalPlan = null;
  if (targetRps !== null && Number.isInteger(targetRps) && targetRps > 0) {
    arrivalPlan = scenarioArrivalPlan(targetRps);
    if (scheduledSeconds !== null) {
      const derived = arrivalPlan.endpoint_rps * scheduledSeconds;
      if (Number.isSafeInteger(derived)) {
        expectedPerEndpoint = derived;
      } else {
        errors.push('expected_attempts_per_endpoint_not_integer');
      }
    }
  } else {
    errors.push('approved_aggregate_rps_missing_or_invalid');
  }

  const recordedPlan = manifest.arrival_rate_plan;
  const expectedOffset = targetRps !== null && Number.isInteger(targetRps) && targetRps > 0
    ? scenarioStartOffsetMs(targetRps)
    : null;
  if (!recordedPlan || arrivalPlan === null
    || !sameNumber(recordedPlan.rate_per_scenario, arrivalPlan.rate_per_scenario, 1e-9)
    || recordedPlan.time_unit !== arrivalPlan.time_unit
    || !sameNumber(recordedPlan.endpoint_rps, arrivalPlan.endpoint_rps, 1e-9)
    || !sameNumber(recordedPlan.aggregate_rps, arrivalPlan.aggregate_rps, 1e-9)
    || !sameNumber(recordedPlan.scenario_start_offset_ms, expectedOffset, 1e-9)
    || scheduledSeconds === null
    || !sameNumber(recordedPlan.scenario_duration_seconds,
      scheduledSeconds - expectedOffset / 1000, 1e-9)) {
    errors.push('arrival_rate_plan_missing_or_mismatched');
  }

  for (const endpoint of ENDPOINTS) {
    const evidence = endpoints[endpoint];
    if (expectedPerEndpoint === null || evidence.expected_attempts === null
      || evidence.expected_attempts !== expectedPerEndpoint) {
      errors.push(`${endpoint}_expected_attempts_per_endpoint_mismatch`);
    }
    if (expectedPerEndpoint !== null && evidence.attempted_requests !== expectedPerEndpoint) {
      errors.push(`${endpoint}_actual_requests_do_not_match_approved_schedule`);
    }
    const endpointObservedRps = scheduledSeconds !== null && scheduledSeconds > 0
      && evidence.attempted_requests !== null
      ? evidence.attempted_requests / scheduledSeconds
      : null;
    if (endpointObservedRps === null || !sameNumber(evidence.observed_rps, endpointObservedRps, 1e-9)) {
      errors.push(`${endpoint}_observed_arrival_rate_missing_or_mismatched`);
    }
  }
  if (endpoints.conflicts.attempted_requests !== null
    && endpoints.free_slots.attempted_requests !== null
    && endpoints.conflicts.attempted_requests !== endpoints.free_slots.attempted_requests) {
    errors.push('endpoint_attempt_distribution_not_50_50');
  }

  const generator = manifest.generator_health;
  if (expectedPerEndpoint === null
    || finiteNumber(generator?.expected_requests_per_endpoint) !== expectedPerEndpoint
    || finiteNumber(generator?.actual_requests_per_endpoint?.conflicts) !== endpoints.conflicts.attempted_requests
    || finiteNumber(generator?.actual_requests_per_endpoint?.free_slots) !== endpoints.free_slots.attempted_requests) {
    errors.push('generator_health_request_counts_mismatch');
  }

  const droppedManifestCopies = [
    finiteNumber(manifest.dropped_iterations),
    finiteNumber(manifest.measurement_evidence?.dropped_iterations),
  ];
  const generatorDropped = finiteNumber(generator?.dropped_iterations);
  if (droppedManifestCopies.some((value) => value === null)
    || droppedManifestCopies.some((value) => value !== droppedManifestCopies[0])) {
    errors.push('dropped_iterations_manifest_copies_missing_or_mismatched');
  }
  const rawDropped = rawEvidence.dropped_iterations;
  let droppedIterations = null;
  let droppedEvidenceStatus = 'unavailable';
  if (rawDropped.invalid) {
    errors.push('raw_dropped_iterations_invalid');
    droppedEvidenceStatus = 'invalid';
  } else if (rawDropped.available) {
    droppedIterations = rawDropped.value;
    droppedEvidenceStatus = 'raw_k6';
    if (droppedManifestCopies[0] === null || !sameNumber(droppedIterations, droppedManifestCopies[0], 1e-9)) {
      errors.push('dropped_iterations_raw_manifest_mismatch');
    }
  } else if (droppedManifestCopies.every((value) => value === 0)) {
    droppedIterations = 0;
    droppedEvidenceStatus = 'zero_confirmed_by_task03_manifest';
  } else {
    errors.push('raw_dropped_iterations_missing');
  }
  if (droppedIterations !== null && droppedIterations > 0) {
    errors.push('dropped_iterations_nonzero');
  }
  if (generatorDropped !== null && droppedManifestCopies[0] !== null
    && !sameNumber(generatorDropped, droppedManifestCopies[0], 1e-9)) {
    errors.push('dropped_iterations_generator_health_mismatch');
  }
  if (generator?.schedule_sustained !== undefined) {
    const independentlySustained = expectedPerEndpoint !== null
      && endpoints.conflicts.attempted_requests === expectedPerEndpoint
      && endpoints.free_slots.attempted_requests === expectedPerEndpoint
      && droppedIterations === 0;
    if (generator.schedule_sustained !== independentlySustained) {
      errors.push('generator_schedule_flag_disagrees_with_reconciled_workload');
    }
  }

  const observedRps = scheduledSeconds !== null && scheduledSeconds > 0 && totals.attempted !== null
    ? totals.attempted / scheduledSeconds
    : null;
  if (observedRps === null || !sameNumber(manifest.observed_rps, observedRps, 1e-9)) {
    errors.push('observed_arrival_rate_missing_or_mismatched');
  }
  if (targetRps !== null && observedRps !== null && !sameNumber(observedRps, targetRps, 1e-9)) {
    errors.push('observed_arrival_rate_does_not_match_approved_aggregate_rps');
  }

  return {
    target_rps: targetRps,
    scheduled_seconds: scheduledSeconds,
    approved_scheduled_seconds: expectedSeconds,
    expected_attempts_per_endpoint: expectedPerEndpoint,
    actual_attempts_per_endpoint: {
      conflicts: endpoints.conflicts.attempted_requests,
      free_slots: endpoints.free_slots.attempted_requests,
    },
    observed_arrival_rate_by_endpoint_rps: {
      conflicts: scheduledSeconds !== null && scheduledSeconds > 0 && endpoints.conflicts.attempted_requests !== null
        ? endpoints.conflicts.attempted_requests / scheduledSeconds : null,
      free_slots: scheduledSeconds !== null && scheduledSeconds > 0 && endpoints.free_slots.attempted_requests !== null
        ? endpoints.free_slots.attempted_requests / scheduledSeconds : null,
    },
    expected_request_distribution: '50/50',
    observed_request_distribution: endpoints.conflicts.attempted_requests !== null
      && endpoints.free_slots.attempted_requests !== null
      && totals.attempted > 0
      ? {
        conflicts_pct: 100 * endpoints.conflicts.attempted_requests / totals.attempted,
        free_slots_pct: 100 * endpoints.free_slots.attempted_requests / totals.attempted,
      }
      : null,
    dropped_iterations: droppedIterations,
    dropped_iterations_evidence_status: droppedEvidenceStatus,
    observed_arrival_rate_rps: observedRps,
    generator_schedule_flag: generator?.schedule_sustained ?? null,
    generator_schedule_flag_used_as_approval: false,
  };
}

function metricValue(value, reason = null) {
  const available = finiteNumber(value) !== null;
  return {
    value: available ? value : null,
    null_reason: available ? null : reason ?? 'metric_value_unavailable_or_nonfinite',
  };
}

export function calculateDynamicMetrics({ endpoints, attempted, successful, failed, backendCpuSeconds, databaseCpuSeconds }) {
  const x1 = endpoints.conflicts.p95_ms;
  const x2 = endpoints.free_slots.p95_ms;
  const successfulNumber = finiteNumber(successful);
  const attemptedNumber = finiteNumber(attempted);
  const failedNumber = finiteNumber(failed);
  const backendSeconds = finiteNumber(backendCpuSeconds);
  const databaseSeconds = finiteNumber(databaseCpuSeconds);
  const x3 = successfulNumber === null || successfulNumber === 0
    || backendSeconds === null || databaseSeconds === null
    ? null
    : 1000 * (backendSeconds + databaseSeconds) / successfulNumber;
  const x4 = attemptedNumber !== null && attemptedNumber > 0 && failedNumber !== null
    ? 100 * failedNumber / attemptedNumber
    : null;
  return {
    x1_ms: metricValue(x1, endpoints.conflicts.latency_sample_count > 0 ? 'conflict_k6_p95_unavailable' : 'no_conflict_latency_samples'),
    x2_ms: metricValue(x2, endpoints.free_slots.latency_sample_count > 0 ? 'free_slots_k6_p95_unavailable' : 'no_free_slots_latency_samples'),
    x3_cpu_ms_per_success: metricValue(x3,
      successfulNumber === 0 ? 'successful_request_denominator_zero'
        : successfulNumber === null ? 'successful_request_denominator_unavailable'
          : backendSeconds === null || databaseSeconds === null ? 'cpu_counter_evidence_unavailable'
            : 'cpu_metric_unavailable'),
    x4_error_pct: metricValue(x4,
      attemptedNumber === null ? 'attempted_request_denominator_unavailable' : 'attempted_request_denominator_zero'),
  };
}

function configProvenance(manifest, phase) {
  const expectedHash = expectedRunConfigHash(manifest);
  const recordedHash = typeof manifest.config_hash === 'string' ? manifest.config_hash : null;
  const matchesCurrent = expectedHash !== null && recordedHash === expectedHash;
  const status = expectedHash === null
    ? 'unverifiable_missing_protocol_inputs'
    : matchesCurrent
      ? 'matches_current_task03_protocol'
      : 'recorded_historical_hash_not_reproduced';
  return {
    status,
    recorded_config_hash: recordedHash,
    expected_current_config_hash: expectedHash,
    matches_current_task03_protocol: matchesCurrent,
    is_main_phase: phase === 'main',
  };
}

export function validateRunEvidence({
  manifest,
  rawEvidence,
  summary,
  manifestPath = null,
  staticComplexityByState = {},
  frozenCalibration = undefined,
}) {
  const phase = phaseName(manifest.phase);
  const errors = [];
  const warnings = [];
  if (rawEvidence.malformed_line_count > 0) {
    errors.push('raw_k6_stream_contains_malformed_lines');
  }
  if (rawEvidence.malformed_line_count > 0) {
    warnings.push(`malformed_raw_k6_lines:${rawEvidence.malformed_line_count}`);
  }

  validateStateAndFixture(manifest, errors);
  validateApprovedResources(manifest, errors);
  const requestSequence = validateRequestSequence(manifest, manifestPath, errors);
  const endpoints = Object.fromEntries(ENDPOINTS.map((endpoint) => [endpoint,
    normalizeEndpoint(manifest, endpoint, rawEvidence, summary, errors)]));
  const totals = validateRunCounters(manifest, endpoints, errors);
  const workload = validateWorkloadSchedule(manifest, endpoints, totals, rawEvidence, errors);
  const cpu = validateCpuBoundary(manifest, errors);
  const configuration = configProvenance(manifest, phase);
  if (configuration.status === 'recorded_historical_hash_not_reproduced') {
    warnings.push('recorded_config_hash_does_not_match_current_task03_source');
  }
  if (manifest.validity !== 'valid') {
    errors.push(`task03_run_validity_${manifest.validity ?? 'missing'}`);
  }
  const repeatedPhase = phase === 'pilot' || phase === 'main';
  let matchesFrozenCalibration = !repeatedPhase;
  if (repeatedPhase && frozenCalibration?.approved !== true) {
    errors.push(`${phase}_frozen_calibration_missing_or_invalid`);
  } else if (repeatedPhase) {
    const frozenRate = finiteNumber(frozenCalibration.selected_aggregate_rps);
    if (frozenRate === null || manifest.target_rps !== frozenRate) {
      errors.push(`${phase}_rate_does_not_match_frozen_calibration`);
    }
    if (manifest.fixture_checksum !== frozenCalibration.fixture_reference_checksum
      || manifest.fixture_reference_checksum !== frozenCalibration.fixture_reference_checksum) {
      errors.push(`${phase}_fixture_checksum_does_not_match_frozen_calibration`);
    }
    if (!configuration.matches_current_task03_protocol) {
      errors.push(`${phase}_config_hash_not_reproduced_from_current_task03_source`);
    }
    matchesFrozenCalibration = frozenRate !== null
      && manifest.target_rps === frozenRate
      && manifest.fixture_checksum === frozenCalibration.fixture_reference_checksum
      && manifest.fixture_reference_checksum === frozenCalibration.fixture_reference_checksum
      && configuration.matches_current_task03_protocol;
  }

  const staticMeasurement = staticComplexityByState[manifest.state];
  const x5 = staticMeasurement
    && staticMeasurement.state_commit_sha === manifest.state_commit_sha
    ? finiteNumber(staticMeasurement.x5_complexity)
    : null;
  if (x5 === null) {
    warnings.push('static_complexity_unavailable_for_measured_source_state');
  }

  const metrics = calculateDynamicMetrics({
    endpoints,
    attempted: totals.attempted,
    successful: totals.successful,
    failed: totals.failed,
    backendCpuSeconds: cpu.backendSeconds,
    databaseCpuSeconds: cpu.databaseSeconds,
  });
  const allLatencySamplesAvailable = ENDPOINTS.every((endpoint) =>
    endpoints[endpoint].latency_sample_count === endpoints[endpoint].attempted_requests);
  const sqlBusyQueryCount = finiteNumber(manifest.sql_busy_retrieval_query_count);
  const diagnostics = {
    task03_validity: manifest.validity ?? null,
    task03_failure_classification: manifest.failure_classification ?? null,
    task03_failure_reason: manifest.failure_reason ?? null,
    task03_diagnostic_notice: manifest.diagnostic_notice ?? null,
    run_kind: phaseRunKind(manifest),
    timeout_count: ENDPOINTS.reduce((total, endpoint) => total + endpoints[endpoint].timeout_count, 0),
    network_error_count: ENDPOINTS.reduce((total, endpoint) => total + endpoints[endpoint].network_error_count, 0),
    service_failure_status_counts: Object.fromEntries(ENDPOINTS.map((endpoint) => [endpoint,
      Object.fromEntries(Object.entries(endpoints[endpoint].http_status_counts).filter(([status]) => /^5\d\d$/.test(status))),
    ])),
    response_structure_failures: ENDPOINTS.reduce((total, endpoint) => total + endpoints[endpoint].response_structure_failures, 0),
    auth_or_fixture_failures: ENDPOINTS.reduce((total, endpoint) => total + endpoints[endpoint].auth_or_fixture_failures, 0),
    dropped_iterations: workload.dropped_iterations,
    completed_iterations: finiteNumber(manifest.completed_iterations),
    generator_health: manifest.generator_health ?? null,
    arrival_rate_plan: manifest.arrival_rate_plan ?? null,
    vu_utilization: manifest.vu_utilization ?? null,
    runtime_resources: {
      backend: manifest.backend_resources ?? null,
      database: manifest.database_resources ?? null,
      backend_cpu_utilization_pct: finiteNumber(manifest.cpu_counter_boundaries?.backend?.mean_utilization_pct),
      database_cpu_utilization_pct: finiteNumber(manifest.cpu_counter_boundaries?.postgres?.mean_utilization_pct),
      memory_observations: manifest.container_memory ?? null,
      memory_observation_status: manifest.container_memory ? 'recorded' : 'not_recorded_by_task03',
      container_health: manifest.container_health ?? null,
    },
    sql_busy_retrieval_query_count: sqlBusyQueryCount,
    sql_busy_retrieval_query_count_status: sqlBusyQueryCount === null ? 'not_recorded_by_task03' : 'recorded',
    diagnostic_query_plans: manifest.diagnostic_query_plans ?? null,
    request_sequence_provenance: requestSequence,
    boundary_validation: manifest.boundary_validation ?? null,
    backend_cpu_counter_boundaries: manifest.cpu_counter_boundaries?.backend ?? null,
    database_cpu_counter_boundaries: manifest.cpu_counter_boundaries?.postgres ?? null,
    cpu_boundary_skew_ms: { start: cpu.startSkewMs, end: cpu.endSkewMs },
    configuration_provenance: configuration,
    frozen_calibration_provenance: frozenCalibration ?? null,
    matches_frozen_calibration: matchesFrozenCalibration,
    workload_validation: workload,
    raw_line_error_count: rawEvidence.malformed_line_count,
    raw_http_duration_samples_complete: allLatencySamplesAvailable,
    validation_warnings: warnings,
    validation_errors: errors,
  };

  const rowValidity = errors.length === 0 ? 'valid' : 'invalid';
  const notScientificPhase = ['diagnostic', 'smoke'].includes(phase);
  const mainEligible = phase === 'main'
    && rowValidity === 'valid'
    && matchesFrozenCalibration
    && configuration.matches_current_task03_protocol
    && workload.expected_attempts_per_endpoint !== null;
  const pilotEligible = phase === 'pilot'
    && rowValidity === 'valid'
    && matchesFrozenCalibration
    && configuration.matches_current_task03_protocol
    && workload.expected_attempts_per_endpoint !== null;
  const nullReasons = Object.fromEntries(Object.entries(metrics)
    .filter(([, value]) => value.value === null)
    .map(([name, value]) => [name, value.null_reason]));
  if (x5 === null) {
    nullReasons.x5_complexity = 'static_complexity_unavailable_for_measured_source_state';
  }
  return {
    run_id: manifest.run_id ?? path.basename(path.dirname(manifestPath ?? 'unknown')),
    phase,
    task03_phase: manifest.phase ?? null,
    state: manifest.state ?? null,
    state_commit_sha: manifest.state_commit_sha ?? null,
    run_slot: manifest.run_slot ?? null,
    attempt: finiteNumber(manifest.attempt),
    repeat_reason: manifest.repeat_reason ?? null,
    retry_reason: manifest.repeat_reason ?? null,
    image_id: manifest.backend_image_id ?? null,
    image_reference: manifest.backend_image_reference ?? null,
    fixture_checksum: manifest.fixture_checksum ?? null,
    config_hash: manifest.config_hash ?? null,
    target_rps: finiteNumber(manifest.target_rps),
    measurement_start_utc: manifest.measurement_start_utc ?? null,
    measurement_end_utc: manifest.measurement_end_utc ?? null,
    environment: manifest.environment ?? null,
    x1_ms: metrics.x1_ms.value,
    x2_ms: metrics.x2_ms.value,
    x3_cpu_ms_per_success: metrics.x3_cpu_ms_per_success.value,
    x4_error_pct: metrics.x4_error_pct.value,
    x5_complexity: x5,
    metric_null_reasons: nullReasons,
    attempted_requests: totals.attempted,
    successful_requests: totals.successful,
    failed_requests: totals.failed,
    dropped_iterations: workload.dropped_iterations,
    completed_iterations: finiteNumber(manifest.completed_iterations),
    backend_cpu_delta_s: cpu.backendSeconds,
    db_cpu_delta_s: cpu.databaseSeconds,
    observed_arrival_rate_rps: workload.observed_arrival_rate_rps,
    per_endpoint: endpoints,
    validity: rowValidity,
    invalid_reason: errors.length > 0 ? errors.join('; ') : null,
    pilot_sample_eligible: pilotEligible,
    main_sample_eligible: mainEligible,
    excluded_from_main_reason: phase !== 'main'
      ? notScientificPhase ? `${phase}_phase_never_contributes_to_main` : `${phase}_phase_separate_from_main`
      : mainEligible ? null : errors.length > 0 ? errors.join('; ') : 'main_configuration_not_current',
    run_order: finiteNumber(manifest.run_order),
    run_number_for_state: finiteNumber(manifest.run_number_for_state),
    block: finiteNumber(manifest.block),
    tool_versions: manifest.environment?.tool_versions ?? null,
    diagnostics,
    raw_evidence_paths: {
      manifest: manifestPath,
      measurement_raw: manifestPath ? path.join(path.dirname(manifestPath), 'measurement', 'raw.json') : null,
      measurement_summary: manifestPath ? path.join(path.dirname(manifestPath), 'measurement', 'summary.json') : null,
      warmup_raw: manifestPath ? path.join(path.dirname(manifestPath), 'warmup', 'raw.json') : null,
      warmup_summary: manifestPath ? path.join(path.dirname(manifestPath), 'warmup', 'summary.json') : null,
    },
    _comparison: comparisonIdentity(manifest, configuration),
  };
}

function stableJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function comparisonIdentity(manifest, configuration) {
  return {
    target_rps: finiteNumber(manifest.target_rps),
    config_hash: manifest.config_hash ?? null,
    fixture_checksum: manifest.fixture_checksum ?? null,
    request_sequence_sha256: manifest.request_sequence_sha256 ?? null,
    scheduled_arrival_seconds: finiteNumber(manifest.scheduled_arrival_seconds),
    boundary_policy: manifest.boundary_policy ?? null,
    backend_cpu_limit_cores: finiteNumber(manifest.backend_resources?.cpu_limit_cores),
    backend_memory_limit_bytes: finiteNumber(manifest.backend_resources?.memory_limit_bytes),
    database_cpu_limit_cores: finiteNumber(manifest.database_resources?.cpu_limit_cores),
    database_memory_limit_bytes: finiteNumber(manifest.database_resources?.memory_limit_bytes),
    docker_engine_version: manifest.environment?.docker_desktop?.docker_engine ?? null,
    docker_desktop_cpu_cores: finiteNumber(manifest.environment?.docker_desktop?.cpu_cores),
    docker_desktop_memory_bytes: finiteNumber(manifest.environment?.docker_desktop?.memory_bytes),
    host_model: manifest.environment?.host?.model ?? null,
    host_chip: manifest.environment?.host?.chip ?? null,
    host_cpu_cores: finiteNumber(manifest.environment?.host?.logical_cpu_cores),
    host_memory_bytes: finiteNumber(manifest.environment?.host?.physical_memory_bytes),
    k6_version: manifest.environment?.tool_versions?.k6 ?? null,
    backend_java: manifest.environment?.tool_versions?.backend_java ?? null,
    postgres_version: manifest.environment?.tool_versions?.postgres ?? null,
    configuration_matches_current: configuration.matches_current_task03_protocol,
  };
}

function walkManifests(directory, manifests = []) {
  if (!fs.existsSync(directory)) {
    return manifests;
  }
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const child = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      walkManifests(child, manifests);
    } else if (entry.isFile() && entry.name === 'manifest.json') {
      manifests.push(child);
    }
  }
  return manifests;
}

function candidateRunIds(result) {
  const ids = new Map();
  function visit(value, section = 'calibration_result') {
    if (Array.isArray(value)) {
      value.forEach((item) => visit(item, section));
      return;
    }
    if (!value || typeof value !== 'object') {
      return;
    }
    const name = Object.entries(value).find(([key]) => /candidate/i.test(key));
    for (const [key, child] of Object.entries(value)) {
      if (key === 'run_id' && typeof child === 'string') {
        ids.set(child, section);
      } else {
        visit(child, name ? key : section);
      }
    }
  }
  visit(result);
  return ids;
}

function walkFilesNamed(directory, name, files = []) {
  if (!fs.existsSync(directory)) {
    return files;
  }
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const child = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      walkFilesNamed(child, name, files);
    } else if (entry.isFile() && entry.name === name) {
      files.push(child);
    }
  }
  return files;
}

function calibrationResultSource(artifactsDir, resultPath) {
  const relative = path.relative(artifactsDir, resultPath).split(path.sep).join('/');
  if (relative === 'calibration/result.json') {
    return 'original_calibration';
  }
  const amendment = /^calibration\/amendments\/(.+)\/result\.json$/i.exec(relative);
  return amendment ? `calibration_amendment_${amendment[1].replaceAll('/', '_').toLowerCase()}` : 'unrecognized_calibration_result';
}

function loadCalibrationReferences(artifactsDir) {
  const calibrationDirectory = path.join(artifactsDir, 'calibration');
  const expectedFiles = [path.join(calibrationDirectory, 'result.json'),
    ...walkFilesNamed(path.join(calibrationDirectory, 'amendments'), 'result.json')];
  const uniqueFiles = [...new Set(expectedFiles)].sort();
  return uniqueFiles.map((filePath) => {
    if (!fs.existsSync(filePath)) {
      return {
        source: calibrationResultSource(artifactsDir, filePath),
        path: filePath,
        available: false,
        result: null,
        run_ids: [],
      };
    }
    try {
      const result = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      return {
        source: calibrationResultSource(artifactsDir, filePath),
        path: filePath,
        available: true,
        result,
        run_ids: [...candidateRunIds(result).keys()],
      };
    } catch (error) {
      return {
        source: calibrationResultSource(artifactsDir, filePath),
        path: filePath,
        available: false,
        result: null,
        run_ids: [],
        parse_error: error.message,
      };
    }
  });
}

export function validateFrozenCalibration(artifactsDir) {
  const sourceDir = path.resolve(artifactsDir);
  const frozenPath = path.join(sourceDir, 'calibration', 'frozen-config.json');
  const errors = [];
  let frozen = null;
  if (!fs.existsSync(frozenPath)) {
    errors.push('frozen_calibration_config_missing');
  } else {
    try {
      frozen = JSON.parse(fs.readFileSync(frozenPath, 'utf8'));
    } catch {
      errors.push('frozen_calibration_config_invalid_json');
    }
  }

  const selectedRate = finiteNumber(frozen?.selected_aggregate_rps);
  if (selectedRate === null || !Number.isInteger(selectedRate) || selectedRate < 1) {
    errors.push('frozen_calibration_selected_rps_missing_or_invalid');
  }
  let sourceResultPath = path.join(sourceDir, 'calibration', 'result.json');
  if (frozen?.source_result_path !== undefined && frozen.source_result_path !== null) {
    if (typeof frozen.source_result_path !== 'string' || frozen.source_result_path.length === 0
      || path.isAbsolute(frozen.source_result_path)) {
      errors.push('frozen_calibration_source_result_path_invalid');
      sourceResultPath = null;
    } else {
      sourceResultPath = path.resolve(sourceDir, frozen.source_result_path);
    }
  }
  const relativeResultPath = sourceResultPath === null ? null : path.relative(sourceDir, sourceResultPath);
  const sourceInsideArtifacts = relativeResultPath !== null
    && !path.isAbsolute(relativeResultPath)
    && relativeResultPath !== '..'
    && !relativeResultPath.startsWith(`..${path.sep}`);
  if (sourceResultPath !== null && !sourceInsideArtifacts) {
    errors.push('frozen_calibration_source_result_path_outside_artifacts');
  }
  const recognizedSource = sourceInsideArtifacts
    ? calibrationResultSource(sourceDir, sourceResultPath)
    : 'unrecognized_calibration_result';
  if (sourceResultPath !== null && recognizedSource === 'unrecognized_calibration_result') {
    errors.push('frozen_calibration_source_result_path_unrecognized');
  }
  let result = null;
  let sourceResultSha256 = null;
  if (!sourceInsideArtifacts) {
    // A malformed reference is never followed outside the input artifact directory.
  } else if (!fs.existsSync(sourceResultPath)) {
    errors.push('frozen_calibration_referenced_result_missing');
  } else {
    try {
      const bytes = fs.readFileSync(sourceResultPath);
      result = JSON.parse(bytes.toString('utf8'));
      sourceResultSha256 = createHash('sha256').update(bytes).digest('hex');
    } catch {
      errors.push('frozen_calibration_referenced_result_invalid');
    }
  }
  if (typeof frozen?.source_result_sha256 !== 'string'
    || !/^[a-f0-9]{64}$/i.test(frozen.source_result_sha256)
    || frozen.source_result_sha256 !== sourceResultSha256) {
    errors.push('frozen_calibration_source_result_sha256_mismatch');
  }
  if (result?.complete !== true) {
    errors.push('frozen_calibration_result_not_complete');
  }
  if (frozen?.schema_version !== 1) {
    errors.push('frozen_calibration_schema_version_unsupported');
  }
  const expectedResultPhase = recognizedSource === 'original_calibration' ? 'calibration' : 'calibration_amendment';
  if (result && result.phase !== expectedResultPhase) {
    errors.push('frozen_calibration_result_phase_mismatch');
  }
  if (result && recognizedSource.startsWith('calibration_amendment_')) {
    const referencedAmendment = recognizedSource.slice('calibration_amendment_'.length);
    if (typeof result.amendment !== 'string' || result.amendment.toLowerCase() !== referencedAmendment) {
      errors.push('frozen_calibration_amendment_identity_mismatch');
    }
  }
  if (result?.state !== PROTOCOL.calibration.state) {
    errors.push('frozen_calibration_result_state_mismatch');
  }
  if (selectedRate !== null && result?.selected_aggregate_rps !== selectedRate) {
    errors.push('frozen_calibration_selected_rps_result_mismatch');
  }
  const fixtureChecksum = PROTOCOL.fixture_reference.checksum;
  if (frozen?.fixture_reference_checksum !== fixtureChecksum
    || result?.fixture_reference_checksum !== fixtureChecksum) {
    errors.push('frozen_calibration_fixture_checksum_mismatch');
  }
  const currentTask03ConfigHash = selectedRate === null ? null : computeConfigHash(selectedRate, {
    run_kind: 'formal',
    warmup_seconds: PROTOCOL.run_protocol.warmup_seconds,
    measurement_seconds: PROTOCOL.run_protocol.measurement_seconds,
  }).toString('hex');
  if (typeof frozen?.config_hash !== 'string'
    || frozen.config_hash !== currentTask03ConfigHash) {
    errors.push('frozen_calibration_task03_config_hash_mismatch');
  }

  return {
    approved: errors.length === 0,
    path: frozenPath,
    source: recognizedSource,
    source_result_path: sourceResultPath,
    source_result_sha256: sourceResultSha256,
    selected_aggregate_rps: selectedRate,
    fixture_reference_checksum: frozen?.fixture_reference_checksum ?? null,
    recorded_task03_config_hash: frozen?.config_hash ?? null,
    expected_current_task03_config_hash: currentTask03ConfigHash,
    source_result_complete: result?.complete ?? null,
    source_result_selected_aggregate_rps: finiteNumber(result?.selected_aggregate_rps),
    validation_errors: errors,
  };
}

export function summarizeFiveRunValues(values, expectedCount = PROTOCOL.run_protocol.main_runs_per_state) {
  const present = values.filter((value) => Number.isFinite(value));
  if (present.length !== expectedCount) {
    return {
      expected_run_count: expectedCount,
      available_run_count: present.length,
      median: null,
      minimum: null,
      maximum: null,
      range: null,
      status: present.length === 0 ? 'missing' : 'incomplete',
    };
  }
  const sorted = [...present].sort((left, right) => left - right);
  const minimum = sorted[0];
  const maximum = sorted[sorted.length - 1];
  return {
    expected_run_count: expectedCount,
    available_run_count: present.length,
    median: sorted[Math.floor(sorted.length / 2)],
    minimum,
    maximum,
    range: maximum - minimum,
    status: 'complete',
  };
}

function phaseSummary(runRows, phase) {
  const rows = runRows.filter((row) => row.phase === phase);
  const mainEligibleRows = rows.filter((row) => row.main_sample_eligible);
  const pilotEligibleRows = rows.filter((row) => row.pilot_sample_eligible);
  const slots = new Set(rows.map((row) => row.run_slot).filter((slot) => typeof slot === 'string' && slot.length > 0));
  const eligibleSlots = new Set(mainEligibleRows.map((row) => row.run_slot)
    .filter((slot) => typeof slot === 'string' && slot.length > 0));
  const pilotEligibleSlots = new Set(pilotEligibleRows.map((row) => row.run_slot)
    .filter((slot) => typeof slot === 'string' && slot.length > 0));
  return {
    phase,
    record_count: rows.length,
    unique_run_slot_count: slots.size,
    evidence_valid_count: rows.filter((row) => row.validity === 'valid').length,
    evidence_invalid_count: rows.filter((row) => row.validity !== 'valid').length,
    main_sample_eligible_count: eligibleSlots.size,
    main_sample_eligible_attempt_count: mainEligibleRows.length,
    pilot_sample_eligible_count: pilotEligibleSlots.size,
    pilot_sample_eligible_attempt_count: pilotEligibleRows.length,
    run_ids: rows.map((row) => row.run_id),
    contributes_to_main: mainEligibleRows.length > 0,
  };
}

function plannedSlotIds(phase, state, expectedCount) {
  if (phase === 'pilot') {
    return state === 'S0'
      ? Array.from({ length: expectedCount }, (_, index) => `pilot-S0-${String(index + 1).padStart(2, '0')}`)
      : [];
  }
  return Array.from({ length: expectedCount }, (_, index) =>
    `main-${state}-${String(index + 1).padStart(2, '0')}`);
}

function hasUnfavorableAttemptEvidence(row) {
  const failed = finiteNumber(row.failed_requests);
  const authFixtureFailures = finiteNumber(row.diagnostics?.auth_or_fixture_failures) ?? 0;
  const nonAuthFailures = failed === null ? 0 : Math.max(0, failed - authFixtureFailures);
  return (finiteNumber(row.dropped_iterations) ?? 0) > 0
    || (finiteNumber(row.diagnostics?.timeout_count) ?? 0) > 0
    || nonAuthFailures > 0;
}

function selectPlannedSlots(rows, phase, state, expectedCount, eligibilityField) {
  const planned = plannedSlotIds(phase, state, expectedCount);
  const bySlot = new Map();
  for (const row of rows) {
    if (typeof row.run_slot !== 'string' || row.run_slot.length === 0) {
      continue;
    }
    const slotRows = bySlot.get(row.run_slot) ?? [];
    slotRows.push(row);
    bySlot.set(row.run_slot, slotRows);
  }

  const selectedRows = [];
  const missingPlannedSlots = [];
  const unqualifiedPlannedSlots = [];
  const ambiguousDuplicates = [];
  const preservedAdverseAttempts = [];
  const slotDetails = planned.map((slotId) => {
    const attempts = [...(bySlot.get(slotId) ?? [])].sort((left, right) =>
      (finiteNumber(left.attempt) ?? Number.MAX_SAFE_INTEGER)
      - (finiteNumber(right.attempt) ?? Number.MAX_SAFE_INTEGER));
    const validAttempts = attempts.filter((row) => row.validity === 'valid');
    const eligibleAttempts = validAttempts.filter((row) => row[eligibilityField] === true);
    const adverseAttempts = attempts.filter((row) => row.validity !== 'valid' && hasUnfavorableAttemptEvidence(row));
    if (adverseAttempts.length > 0) {
      preservedAdverseAttempts.push({
        run_slot: slotId,
        run_ids: adverseAttempts.map((row) => row.run_id),
      });
    }
    let selected = null;
    let status = 'missing';
    if (attempts.length === 0) {
      missingPlannedSlots.push(slotId);
    } else if (validAttempts.length > 1) {
      status = 'ambiguous_duplicate_valid_attempts';
      ambiguousDuplicates.push({
        run_slot: slotId,
        run_ids: validAttempts.map((row) => row.run_id),
        attempts: validAttempts.map((row) => row.attempt),
      });
    } else if (adverseAttempts.length > 0) {
      status = 'preserved_adverse_attempt_blocks_retry_selection';
      unqualifiedPlannedSlots.push(slotId);
    } else if (eligibleAttempts.length === 1) {
      selected = eligibleAttempts[0];
      selectedRows.push(selected);
      status = attempts.length > 1 ? 'completed_after_retry' : 'complete';
    } else {
      status = 'no_valid_eligible_attempt';
      unqualifiedPlannedSlots.push(slotId);
    }
    return {
      run_slot: slotId,
      status,
      selected_run_id: selected?.run_id ?? null,
      selected_attempt: finiteNumber(selected?.attempt),
      attempts: attempts.map((row) => ({
        run_id: row.run_id,
        attempt: finiteNumber(row.attempt),
        validity: row.validity ?? 'missing',
        sample_eligible: row[eligibilityField] === true,
        repeat_reason: row.repeat_reason ?? null,
        retry_reason: row.repeat_reason ?? null,
        failure_classification: row.diagnostics?.task03_failure_classification ?? null,
      })),
    };
  });
  const plannedSet = new Set(planned);
  const unexpectedRunSlots = [...bySlot.keys()].filter((slot) => !plannedSet.has(slot)).sort();
  const missingSlotRows = rows.filter((row) => typeof row.run_slot !== 'string' || row.run_slot.length === 0);
  const unexpectedValidRows = rows.filter((row) => row.validity === 'valid'
    && ((!plannedSet.has(row.run_slot)) || typeof row.run_slot !== 'string' || row.run_slot.length === 0));
  return {
    planned_slots: planned,
    observed_planned_slot_count: planned.filter((slot) => (bySlot.get(slot) ?? []).length > 0).length,
    selected_rows: selectedRows,
    missing_planned_slots: missingPlannedSlots,
    unqualified_planned_slots: unqualifiedPlannedSlots,
    ambiguous_duplicate_valid_attempts: ambiguousDuplicates,
    preserved_adverse_attempts: preservedAdverseAttempts,
    unexpected_run_slots: unexpectedRunSlots,
    missing_slot_run_ids: missingSlotRows.map((row) => row.run_id),
    unexpected_valid_run_ids: unexpectedValidRows.map((row) => row.run_id),
    slot_details: slotDetails,
  };
}

export function buildMainStateSummaries(runRows, staticMetrics, expectedCount = PROTOCOL.run_protocol.main_runs_per_state) {
  const staticByState = Object.fromEntries((staticMetrics?.states ?? []).map((item) => [item.state, item]));
  const allMain = runRows.filter((row) => row.phase === 'main');
  const plans = Object.fromEntries(Object.keys(PROTOCOL.architecture_states).map((state) => [state,
    selectPlannedSlots(allMain.filter((row) => row.state === state), 'main', state, expectedCount, 'main_sample_eligible')]));
  const selectedRows = Object.values(plans).flatMap((plan) => plan.selected_rows);
  const identities = new Set(selectedRows.map((row) => stableJson(row._comparison)));
  const unexpectedValidRows = Object.values(plans).some((plan) => plan.unexpected_valid_run_ids.length > 0);
  const globallyComparable = identities.size <= 1 && !unexpectedValidRows;

  return Object.keys(PROTOCOL.architecture_states).map((state) => {
    const rows = allMain.filter((row) => row.state === state);
    const plan = plans[state];
    const eligibleRows = plan.selected_rows;
    const allRowsValid = plan.missing_planned_slots.length === 0
      && plan.unqualified_planned_slots.length === 0
      && plan.ambiguous_duplicate_valid_attempts.length === 0
      && plan.unexpected_run_slots.length === 0
      && plan.missing_slot_run_ids.length === 0
      && eligibleRows.length === expectedCount
      && globallyComparable;
    const staticResult = staticByState[state];
    const dynamicFields = [
      ['x1_ms', 'ms'],
      ['x2_ms', 'ms'],
      ['x3_cpu_ms_per_success', 'CPU ms/request'],
      ['x4_error_pct', '%'],
    ];
    const dynamicMetrics = Object.fromEntries(dynamicFields.map(([field, unit]) => {
      const summary = allRowsValid
        ? summarizeFiveRunValues(eligibleRows.map((row) => row[field]), expectedCount)
        : {
          expected_run_count: expectedCount,
          available_run_count: eligibleRows.filter((row) => Number.isFinite(row[field])).length,
          median: null,
          minimum: null,
          maximum: null,
          range: null,
          status: rows.length === 0
            ? 'not_started'
            : globallyComparable ? 'incomplete' : 'noncomparable',
        };
      return [field, { unit, ...summary }];
    }));

    const x5 = staticResult?.x5_complexity ?? null;
    const status = rows.length === 0
      ? 'not_started'
      : !globallyComparable
        ? 'noncomparable'
        : !allRowsValid
          ? 'incomplete'
          : Object.values(dynamicMetrics).every((metric) => metric.status === 'complete')
            ? 'complete'
            : 'complete_runs_metric_evidence_incomplete';
    return {
      state,
      expected_main_run_count: expectedCount,
      observed_main_run_count: plan.observed_planned_slot_count,
      valid_comparable_main_run_count: globallyComparable ? eligibleRows.length : 0,
      status,
      main_run_ids: eligibleRows.map((row) => row.run_id),
      attempt_run_ids: rows.map((row) => row.run_id),
      missing_planned_slots: plan.missing_planned_slots,
      unqualified_planned_slots: plan.unqualified_planned_slots,
      ambiguous_duplicate_valid_attempts: plan.ambiguous_duplicate_valid_attempts,
      preserved_adverse_attempts: plan.preserved_adverse_attempts,
      unexpected_run_slots: plan.unexpected_run_slots,
      slot_details: plan.slot_details,
      common_protocol_identity: globallyComparable && identities.size > 0
        ? selectedRows[0]?._comparison ?? null
        : null,
      dynamic_metrics: dynamicMetrics,
      x5_complexity: {
        unit: 'count',
        value: x5,
        source_commit_sha: staticResult?.state_commit_sha ?? null,
        status: x5 === null ? 'missing_static_evidence' : 'deterministic_static_metric',
      },
    };
  });
}

export function summarizePilotEvidence(runRows, expectedCount, calibrationApproved) {
  const rows = runRows.filter((row) => row.phase === 'pilot');
  const s0Rows = rows.filter((row) => row.state === 'S0');
  const plan = selectPlannedSlots(s0Rows, 'pilot', 'S0', expectedCount, 'pilot_sample_eligible');
  const validS0Rows = plan.selected_rows;
  const identities = new Set(validS0Rows.map((row) => stableJson(row._comparison)));
  const comparable = identities.size <= 1
    && plan.unexpected_valid_run_ids.length === 0
    && plan.unexpected_run_slots.length === 0;
  const complete = plan.missing_planned_slots.length === 0
    && plan.unqualified_planned_slots.length === 0
    && plan.ambiguous_duplicate_valid_attempts.length === 0
    && validS0Rows.length === expectedCount;
  const status = rows.length === 0
    ? calibrationApproved ? 'not_started' : 'not_started_calibration_not_approved'
    : !comparable
      ? 'noncomparable'
      : !complete
        ? 'incomplete'
        : 'complete';
  return {
    expected_s0_run_count: expectedCount,
    record_count: rows.length,
    observed_run_count: plan.observed_planned_slot_count,
    valid_comparable_run_count: comparable ? validS0Rows.length : 0,
    run_ids: validS0Rows.map((row) => row.run_id),
    attempt_run_ids: rows.map((row) => row.run_id),
    invalid_run_ids: rows.filter((row) => row.validity !== 'valid').map((row) => row.run_id),
    missing_planned_slots: plan.missing_planned_slots,
    unqualified_planned_slots: plan.unqualified_planned_slots,
    ambiguous_duplicate_valid_attempts: plan.ambiguous_duplicate_valid_attempts,
    preserved_adverse_attempts: plan.preserved_adverse_attempts,
    unexpected_run_slots: plan.unexpected_run_slots,
    slot_details: plan.slot_details,
    status,
  };
}

function cleanRow(row) {
  const { _comparison, ...output } = row;
  return output;
}

export async function collectMetrics({ artifactsDir, staticMetrics, manifestPaths = null }) {
  const sourceDir = path.resolve(artifactsDir);
  const paths = manifestPaths ?? walkManifests(path.join(sourceDir, 'runs'));
  const calibrationReferences = loadCalibrationReferences(sourceDir);
  const originalCalibration = calibrationReferences.find((item) => item.source === 'original_calibration');
  const amendmentCalibrations = calibrationReferences.filter((item) => item.source.startsWith('calibration_amendment_'));
  const frozenCalibration = validateFrozenCalibration(sourceDir);
  const referencedRunIds = new Map();
  for (const reference of calibrationReferences) {
    for (const runId of reference.run_ids) {
      const current = referencedRunIds.get(runId) ?? [];
      referencedRunIds.set(runId, [...current, reference.source]);
    }
  }

  const rows = [];
  for (const manifestPath of paths.sort()) {
    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (error) {
      rows.push({
        run_id: path.basename(path.dirname(manifestPath)),
        phase: 'unknown',
        state: null,
        state_commit_sha: null,
        run_slot: null,
        attempt: null,
        repeat_reason: null,
        retry_reason: null,
        image_id: null,
        fixture_checksum: null,
        config_hash: null,
        target_rps: null,
        measurement_start_utc: null,
        measurement_end_utc: null,
        x1_ms: null,
        x2_ms: null,
        x3_cpu_ms_per_success: null,
        x4_error_pct: null,
        x5_complexity: null,
        attempted_requests: null,
        successful_requests: null,
        failed_requests: null,
        dropped_iterations: null,
        backend_cpu_delta_s: null,
        db_cpu_delta_s: null,
        per_endpoint: null,
        validity: 'invalid',
        invalid_reason: `manifest_json_invalid:${error.message}`,
        raw_evidence_paths: { manifest: manifestPath },
      });
      continue;
    }

    const rawPath = path.join(path.dirname(manifestPath), 'measurement', 'raw.json');
    const summaryPath = path.join(path.dirname(manifestPath), 'measurement', 'summary.json');
    const evidenceErrors = [];
    let rawEvidence = createRawEvidenceAccumulator();
    let summary = null;
    if (!fs.existsSync(rawPath)) {
      evidenceErrors.push('measurement_raw_stream_missing');
    } else {
      rawEvidence = await readRawK6File(rawPath, 'measurement');
    }
    if (!fs.existsSync(summaryPath)) {
      evidenceErrors.push('measurement_summary_missing');
    } else {
      try {
        summary = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
      } catch (error) {
        evidenceErrors.push(`measurement_summary_json_invalid:${error.message}`);
      }
    }
    const row = validateRunEvidence({
      manifest,
      rawEvidence,
      summary,
      manifestPath,
      staticComplexityByState: Object.fromEntries((staticMetrics?.states ?? []).map((item) => [item.state, item])),
      frozenCalibration,
    });
    if (evidenceErrors.length > 0) {
      row.validity = 'invalid';
      row.invalid_reason = [...(row.invalid_reason ? [row.invalid_reason] : []), ...evidenceErrors].join('; ');
      row.diagnostics.validation_errors.push(...evidenceErrors);
      row.main_sample_eligible = false;
      row.excluded_from_main_reason = evidenceErrors.join('; ');
    }
    row.calibration_result_references = referencedRunIds.get(row.run_id) ?? [];
    row.evidence_role = row.calibration_result_references.length > 0
      ? 'referenced_calibration_candidate'
      : row.phase === 'calibration' || row.phase === 'calibration_amendment'
        || row.phase?.startsWith('calibration_amendment_')
        ? 'unreferenced_calibration_attempt'
        : row.phase === 'diagnostic' || row.phase === 'smoke'
          ? `${row.phase}_only`
          : row.phase === 'main' || row.phase === 'pilot'
            ? `${row.phase}_sample_record`
            : 'unclassified_run';
    rows.push(row);
  }

  const phaseNames = [...new Set(rows.map((row) => row.phase))].sort();
  const phaseSummaries = phaseNames.map((phase) => phaseSummary(rows, phase));
  const mainStateSummaries = buildMainStateSummaries(rows, staticMetrics);

  return {
    schema_version: 'task04-metrics-collection-v1',
    generated_at_utc: new Date().toISOString(),
    artifacts_directory: sourceDir,
    task03_input_is_read_only: true,
    fixture_reference_checksum: PROTOCOL.fixture_reference.checksum,
    run_table: rows.map(cleanRow),
    phase_summaries: phaseSummaries,
    calibration_decisions: {
      formal_run_gate: {
        approved: frozenCalibration.approved,
        selected_aggregate_rps: frozenCalibration.approved ? frozenCalibration.selected_aggregate_rps : null,
        source: frozenCalibration.approved ? frozenCalibration.source : null,
        frozen_config_path: frozenCalibration.path,
        source_result_path: frozenCalibration.source_result_path,
        source_result_sha256: frozenCalibration.source_result_sha256,
        validation_errors: frozenCalibration.validation_errors,
      },
      original: originalCalibration?.available ? {
        available: true,
        result_path: originalCalibration.path,
        complete: originalCalibration.result.complete ?? null,
        decision: originalCalibration.result.decision ?? null,
        selected_aggregate_rps: originalCalibration.result.selected_aggregate_rps ?? null,
        tested_rates_rps: originalCalibration.result.tested_rates_rps ?? null,
        candidate_count: originalCalibration.run_ids.length,
      } : { available: false, result_path: originalCalibration?.path ?? null },
      amendments: amendmentCalibrations.map((amendment) => amendment.available ? {
        source: amendment.source,
        available: true,
        result_path: amendment.path,
        complete: amendment.result.complete ?? null,
        decision: amendment.result.decision ?? null,
        selected_aggregate_rps: finiteNumber(amendment.result.selected_aggregate_rps),
        tested_rates_rps: amendment.result.tested_rates_rps ?? null,
        candidate_count: amendment.run_ids.length,
        original_result_sha256: amendment.result.original_result_sha256 ?? null,
        referenced_by_frozen_config: frozenCalibration.source === amendment.source,
      } : {
        source: amendment.source,
        available: false,
        result_path: amendment.path,
        parse_error: amendment.parse_error ?? null,
      }),
      formal_pilot_or_main_runs_started_by_collector: false,
    },
    pilot_status: summarizePilotEvidence(rows, PROTOCOL.run_protocol.pilot_runs_per_state, frozenCalibration.approved),
    main_state_summaries: mainStateSummaries,
    static_metrics: staticMetrics,
    limitations: [
      'The Task 03 frozen-config.json is the only formal calibration approval source; referenced result hashes, selected rates, fixture checksum, and current Task 03 calibration configuration are validated before pilot or main eligibility.',
      'Task 03 run manifests use a run-specific config hash that includes timeout and drain parameters; it is validated against current Task 03 files and the frozen rate, while the frozen config hash follows Task 03’s separate frozen-calibration contract.',
      'Every pilot and main run is reconciled against the approved aggregate rate, scheduled duration, per-endpoint expected attempts, raw request counts, 50/50 mix, dropped iterations, and observed arrival rate.',
      'Historical Task 03 run configuration hashes are retained and compared to the current Task 03 protocol; hashes that do not reproduce from current files cannot qualify a formal sample.',
      'The collector consumes the recorded k6 per-endpoint p(95) value so the original k6 percentile convention is preserved; raw sample counts are reconciled separately.',
      'Retries remain separate run-table rows; summaries count unique planned run slots. A slot with more than one valid attempt is ambiguous and cannot be selected. Missing and unqualified planned slots are reported explicitly.',
      'A state summary is emitted only from five valid, comparable planned main slots. Incomplete, absent, ambiguous, or noncomparable samples retain null summaries.',
    ],
  };
}

export function defaultMetricsOutputDirectory() {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return path.join(HARNESS_DIR, 'output', 'metrics', `collection-${stamp}`);
}

export function writeMetricsOutput(result, outputDir) {
  const directory = path.resolve(outputDir);
  const outputFile = path.join(directory, 'metrics-collection.json');
  if (fs.existsSync(outputFile)) {
    throw new Error(`Refusing to replace existing Task 04 output: ${outputFile}`);
  }
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(outputFile, `${JSON.stringify(result, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
  return outputFile;
}

export function sha256Text(value) {
  return createHash('sha256').update(value).digest('hex');
}
