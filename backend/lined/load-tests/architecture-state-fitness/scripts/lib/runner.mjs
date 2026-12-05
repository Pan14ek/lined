import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

import {
  assertContainerLimits,
  collectContainerCounters,
  inspectContainer,
  readDockerDesktopResources,
  readHostConfiguration,
  readRuntimeVersions,
} from './docker-api.mjs';
import { run } from './db.mjs';
import {
  arrivalScheduleSustained,
  assertCalibrationResultResumable,
  calibrationCandidatePasses,
  endpointArrivalCountSustained,
  nextAttemptPlan,
  scenarioArrivalPlan,
  scenarioStartOffsetMs,
  selectCalibrationRate,
} from './calibration.mjs';
import {
  BACKEND_CONTAINER_NAME,
  BASE_URL,
  COMPOSE_PATH,
  DB_CONTAINER_NAME,
  HARNESS_DIR,
  OUTPUT_DIR,
  PROTOCOL,
  PROJECT_NAME,
  REPO_DIR,
  SECRETS_PATH,
  WORKLOAD_MANIFEST_PATH,
  composeArgs,
  computeConfigHash,
  ensureFixture,
  ensureOutputDirectory,
  loadJson,
  shellSafeTimestamp,
} from './task03-config.mjs';
import { requestSequenceHash, writeK6Workload, removeK6Workload } from './workload.mjs';
import { aggregateEndpointPoint, createEndpointEvidence } from './k6-evidence.mjs';

const DB_SERVICE = 'postgres-architecture-state-fitness';
const BACKEND_SERVICE = 'backend-architecture-state-fitness';
const FIXTURE_STOP_SCRIPT = path.join(HARNESS_DIR, 'scripts', 'stop-backend.mjs');
const FIXTURE_VALIDATE_SCRIPT = path.join(HARNESS_DIR, 'scripts', 'validate.mjs');
const K6_SCRIPT = path.join(HARNESS_DIR, 'k6', 'load.js');
const PLATFORM = 'linux/arm64';

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temporaryPath = `${filePath}.tmp`;
  fs.writeFileSync(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporaryPath, filePath);
}

function taskError(message, classification, validity = 'infrastructure_failure') {
  const error = new Error(message);
  error.classification = classification;
  error.validity = validity;
  return error;
}

function execute(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd ?? HARNESS_DIR,
      env: options.env ?? process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      const text = chunk.toString();
      stdout += text;
      if (options.stream !== false) {
        process.stdout.write(text);
      }
    });
    child.stderr.on('data', (chunk) => {
      const text = chunk.toString();
      stderr += text;
      if (options.stream !== false) {
        process.stderr.write(text);
      }
    });
    child.on('error', reject);
    child.on('close', (exitCode, signal) => {
      resolve({ exit_code: exitCode, signal, stdout, stderr, pid: child.pid });
    });
  });
}

async function runChecked(command, args, options = {}) {
  const result = await execute(command, args, options);
  if (result.exit_code !== 0) {
    const detail = result.stderr.trim().slice(-3000);
    throw taskError(
      `${command} exited with code ${result.exit_code ?? 'unknown'}${detail ? `: ${detail}` : ''}`,
      options.classification ?? 'infrastructure_failure',
      options.validity ?? 'infrastructure_failure',
    );
  }
  return result.stdout.trim();
}

async function captureProcessCpu(pid) {
  try {
    const value = await run('ps', ['-o', '%cpu=', '-p', String(pid)]);
    const percent = Number.parseFloat(value);
    return Number.isFinite(percent) ? percent : null;
  } catch {
    return null;
  }
}

function startPostgresActivitySampler(directory) {
  const outputPath = path.join(directory, 'postgres-activity.jsonl');
  const query = `SELECT COALESCE(json_agg(row_to_json(activity)), '[]'::json) FROM (
    SELECT clock_timestamp() AS observed_at_utc, pid, application_name, state,
      wait_event_type, wait_event, clock_timestamp() - query_start AS active_for,
      LEFT(query, 500) AS query
    FROM pg_stat_activity
    WHERE datname = current_database() AND pid <> pg_backend_pid()
      AND backend_type = 'client backend' AND state = 'active'
  ) AS activity`;
  let active = true;
  let pending = null;

  const capture = async () => {
    if (!active || pending) {
      return pending;
    }
    pending = (async () => {
      const capturedAt = new Date().toISOString();
      try {
        const result = await run('docker', [
          'exec', DB_CONTAINER_NAME, 'psql', '-X', '-t', '-A', '-U', 'fixture',
          '-d', 'architecture_state_fitness', '-c', query,
        ]);
        const sample = { captured_at_utc: capturedAt, activity: JSON.parse(result || '[]') };
        fs.appendFileSync(outputPath, `${JSON.stringify(sample)}\n`, { mode: 0o600 });
      } catch (error) {
        fs.appendFileSync(outputPath, `${JSON.stringify({
          captured_at_utc: capturedAt,
          capture_error: error.message,
        })}\n`, { mode: 0o600 });
      }
    })();
    await pending;
    pending = null;
  };

  const timer = setInterval(() => { void capture(); }, 1000);
  timer.unref();
  void capture();
  return {
    outputPath,
    stop: async () => {
      active = false;
      clearInterval(timer);
      await pending;
    },
  };
}

async function captureDiagnosticQueryPlans(directory) {
  const from = PROTOCOL.fixture_window.from;
  const to = PROTOCOL.fixture_window.to;
  const members = '1,2,3,4,5,6,7,8,9,10';
  const queries = {
    conflicts: `SELECT e.* FROM events e WHERE e.lobby_id = 1
      AND e.start_at < '${to}'::timestamptz AND e.end_at > '${from}'::timestamptz
      ORDER BY e.start_at ASC`,
    free_slots: `SELECT DISTINCT e.* FROM events e
      LEFT JOIN lobby_members shared_member ON shared_member.lobby_id = e.lobby_id
      LEFT JOIN lobbies lobby ON lobby.id = e.lobby_id
      WHERE e.start_at < '${to}'::timestamptz AND e.end_at > '${from}'::timestamptz
        AND (e.owner_id IN (${members}) OR (e.visibility = 'SHARED'
          AND (lobby.owner_id IN (${members}) OR shared_member.user_id IN (${members}))))
      ORDER BY e.start_at ASC`,
  };
  const evidence = {};
  for (const [endpoint, sql] of Object.entries(queries)) {
    try {
      const plan = await run('docker', [
        'exec', DB_CONTAINER_NAME, 'psql', '-X', '-t', '-A', '-v', 'ON_ERROR_STOP=1',
        '-U', 'fixture', '-d', 'architecture_state_fitness', '-c',
        `EXPLAIN (ANALYZE, BUFFERS, VERBOSE, FORMAT JSON) ${sql}`,
      ]);
      const planPath = path.join(directory, `query-plan-${endpoint}.json`);
      fs.writeFileSync(planPath, `${plan}\n`, { mode: 0o600 });
      evidence[endpoint] = { path: path.basename(planPath), captured: true };
    } catch (error) {
      evidence[endpoint] = { captured: false, error: error.message };
    }
  }
  return evidence;
}

async function captureDiagnosticLogs(startedAt, endedAt, directory) {
  const logs = {};
  for (const [name, container] of [
    ['backend', BACKEND_CONTAINER_NAME],
    ['postgres', DB_CONTAINER_NAME],
  ]) {
    const result = await execute('docker', [
      'logs', '--timestamps', `--since=${startedAt}`, `--until=${endedAt}`, container,
    ], { stream: false });
    const logPath = path.join(directory, `${name}.log`);
    const content = `${result.stdout}${result.stderr}`;
    fs.writeFileSync(logPath, content, { mode: 0o600 });
    logs[name] = {
      path: path.basename(logPath),
      bytes: Buffer.byteLength(content),
      exit_code: result.exit_code,
    };
  }
  return logs;
}

async function runK6({ phase, targetRps, durationSeconds, requestTimeoutMs, gracefulStopSeconds, workloadFile, directory, afterExit }) {
  const startOffsetMs = scenarioStartOffsetMs(targetRps);
  const scenarioDurationMs = Math.round(durationSeconds * 1000) - startOffsetMs;
  const rawPath = path.join(directory, 'raw.json');
  const summaryPath = path.join(directory, 'summary.json');
  const environment = {
    ...process.env,
    BASE_URL,
    TARGET_RPS: String(targetRps),
    PHASE: phase,
    DURATION: `${(scenarioDurationMs / 1000).toFixed(3)}s`,
    ARRIVAL_START_OFFSET_MS: String(startOffsetMs),
    REQUEST_TIMEOUT_MS: String(requestTimeoutMs),
    GRACEFUL_STOP_SECONDS: String(gracefulStopSeconds),
    PREALLOCATED_VUS: String(PROTOCOL.run_protocol.preallocated_vus_per_scenario),
    MAX_VUS: String(PROTOCOL.run_protocol.max_vus_per_scenario),
    WORKLOAD_FILE: workloadFile,
    SUMMARY_PATH: summaryPath,
  };
  const args = ['run', '--out', `json=${rawPath}`, K6_SCRIPT];
  console.log(
    `Starting k6 ${phase}: aggregate ${targetRps} RPS, `
      + `${durationSeconds}s phase window, two endpoint scenarios.`,
  );

  const child = spawn('k6', args, {
    cwd: HARNESS_DIR,
    env: environment,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  const cpuSamples = [];
  let sampling = false;
  const sampleCpu = async () => {
    if (!child.pid || sampling) {
      return;
    }
    sampling = true;
    const percent = await captureProcessCpu(child.pid);
    if (percent !== null) {
      cpuSamples.push(percent);
    }
    sampling = false;
  };
  const timer = setInterval(sampleCpu, 5000);
  timer.unref();
  child.stdout.on('data', (chunk) => {
    const text = chunk.toString();
    stdout += text;
    process.stdout.write(text);
  });
  child.stderr.on('data', (chunk) => {
    const text = chunk.toString();
    stderr += text;
    process.stderr.write(text);
  });

  let exitCode;
  let signal;
  try {
    ({ exitCode, signal } = await new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code, childSignal) => {
        resolve({ exitCode: code, signal: childSignal });
      });
    }));
  } finally {
    clearInterval(timer);
  }
  await sampleCpu();
  await afterExit?.();
  return {
    exit_code: exitCode,
    signal,
    stdout,
    stderr,
    raw_path: rawPath,
    summary_path: summaryPath,
    host_cpu_percent: {
      samples: cpuSamples.length,
      mean: cpuSamples.length === 0
        ? null
        : cpuSamples.reduce((total, sample) => total + sample, 0) / cpuSamples.length,
      max: cpuSamples.length === 0 ? null : Math.max(...cpuSamples),
      machine_capacity_percent: cpuSamples.length === 0
        ? null
        : Math.max(...cpuSamples) / (PROTOCOL.resources.host.cpu_cores * 100) * 100,
    },
  };
}

function findMetric(summary, name, endpoint, phase) {
  const metrics = summary.metrics ?? {};
  const taggedName = Object.keys(metrics).find((key) => key.startsWith(`${name}{`)
    && key.includes(`endpoint:${endpoint}`)
    && key.includes(`phase:${phase}`));
  const metric = taggedName ? metrics[taggedName] : null;
  return metric?.values ?? null;
}

function trendResult(summary, endpoint, phase, sampleCount) {
  const values = findMetric(summary, 'endpoint_response_duration_ms', endpoint, phase);
  if (!values) {
    return {
      count: sampleCount,
      min: null,
      avg: null,
      median: null,
      p95: null,
      p99: null,
      max: null,
    };
  }
  const numberOrNull = (value) => Number.isFinite(Number(value)) ? Number(value) : null;
  return {
    count: sampleCount,
    min: numberOrNull(values.min),
    avg: numberOrNull(values.avg),
    median: numberOrNull(values.med),
    p95: numberOrNull(values['p(95)']),
    p99: numberOrNull(values['p(99)']),
    max: numberOrNull(values.max),
  };
}

function summaryCounts(summary, evidence, phase, durationSeconds, targetRps) {
  const endpoints = {};
  for (const endpoint of ['conflicts', 'free_slots']) {
    const counters = evidence.endpoints[endpoint];
    const duration = trendResult(summary, endpoint, phase, counters.response_duration_samples);
    endpoints[endpoint] = {
      attempted_requests: counters.request_attempts,
      successful_requests: counters.request_successes,
      failed_requests: counters.request_failures,
      auth_or_fixture_failures: counters.auth_or_fixture_failures,
      response_structure_failures: counters.response_structure_failures,
      response_time_ms: duration,
      observed_rps: durationSeconds > 0
        ? counters.request_attempts / durationSeconds
        : null,
    };
  }
  const attempts = endpoints.conflicts.attempted_requests + endpoints.free_slots.attempted_requests;
  const successes = endpoints.conflicts.successful_requests + endpoints.free_slots.successful_requests;
  const failures = endpoints.conflicts.failed_requests + endpoints.free_slots.failed_requests;
  const droppedIterations = Number(summary.metrics?.dropped_iterations?.values?.count ?? 0);
  const completedIterations = Number(summary.metrics?.iterations?.values?.count ?? 0);
  const vus = summary.metrics?.vus?.values ?? {};
  const vusMax = summary.metrics?.vus_max?.values ?? {};
  const expectedPerEndpoint = (durationSeconds * targetRps) / 2;
  return {
    endpoints,
    attempted_requests: attempts,
    successful_requests: successes,
    failed_requests: failures,
    failed_request_rate_pct: attempts > 0 ? failures / attempts * 100 : null,
    dropped_iterations: droppedIterations,
    completed_iterations: completedIterations,
    vus: {
      current: Number.isFinite(Number(vus.value)) ? Number(vus.value) : null,
      max_observed: Number.isFinite(Number(vus.max)) ? Number(vus.max) : null,
      allocated_max: Number.isFinite(Number(vusMax.max)) ? Number(vusMax.max) : null,
    },
    expected_requests_per_endpoint: expectedPerEndpoint,
  };
}

async function rawEndpointEvidence(rawPath, phase) {
  const evidence = createEndpointEvidence();
  const input = fs.createReadStream(rawPath, { encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });
  for await (const line of lines) {
    try {
      const point = JSON.parse(line);
      aggregateEndpointPoint(evidence, point, phase);
    } catch {
      // Preserve malformed lines in the raw file and report the parse issue through evidence validation.
    }
  }
  return evidence;
}

function cpuDelta(start, end) {
  if (start.id !== end.id) {
    throw new Error(`Container identity changed between CPU samples: ${start.id} -> ${end.id}`);
  }
  const deltaNs = end.cpu.counter_ns - start.cpu.counter_ns;
  const elapsedSeconds = (Date.parse(end.cpu.read_at_utc) - Date.parse(start.cpu.read_at_utc)) / 1000;
  if (deltaNs < 0 || elapsedSeconds <= 0) {
    throw new Error('CPU counter decreased or elapsed time was not positive.');
  }
  const deltaSeconds = deltaNs / 1_000_000_000;
  return {
    container_id: start.id,
    image_id: start.image_id,
    image_reference: start.image_reference,
    allocated_cpu_cores: start.cpu_limit_cores,
    start: start.cpu,
    end: end.cpu,
    delta_cpu_seconds: deltaSeconds,
    elapsed_seconds: elapsedSeconds,
    mean_utilization_pct: start.cpu_limit_cores
      ? deltaSeconds / (start.cpu_limit_cores * elapsedSeconds) * 100
      : null,
  };
}

async function stopFixtureBackend() {
  await runChecked(process.execPath, [FIXTURE_STOP_SCRIPT], {
    cwd: HARNESS_DIR,
    classification: 'fixture_backend_handoff_failure',
  });
  try {
    const response = await fetch('http://127.0.0.1:8099/actuator/health', {
      signal: AbortSignal.timeout(1000),
    });
    if (response) {
      throw taskError(
        'The Task 02 host-side backend still answers on 127.0.0.1:8099; refusing to start the measured backend.',
        'fixture_backend_handoff_failure',
      );
    }
  } catch (error) {
    if (error.classification) {
      throw error;
    }
  }
}

async function removeMeasuredBackend() {
  let snapshot;
  try {
    snapshot = await inspectContainer(BACKEND_CONTAINER_NAME);
  } catch {
    return;
  }
  if (snapshot.compose_project !== PROJECT_NAME) {
    throw taskError(
      `Container name ${BACKEND_CONTAINER_NAME} is owned by Compose project ${snapshot.compose_project}; refusing to stop it.`,
      'container_identity_mismatch',
    );
  }
  if (snapshot.running) {
    await runChecked('docker', composeArgs('--profile', 'measured', 'stop', BACKEND_SERVICE));
  }
  await runChecked('docker', composeArgs('--profile', 'measured', 'rm', '-f', BACKEND_SERVICE));
}

async function ensureDatabase() {
  await runChecked('docker', composeArgs('up', '-d', '--wait', DB_SERVICE));
  const database = await inspectContainer(DB_CONTAINER_NAME);
  if (database.compose_project !== PROJECT_NAME) {
    throw taskError('The fixture database container is not owned by the Task 02 Compose project.', 'fixture_container_mismatch', 'invalid');
  }
  assertContainerLimits(database, PROTOCOL.resources.postgres, 'PostgreSQL');
  if (!database.running) {
    throw taskError('The fixture database did not become healthy.', 'database_not_running');
  }
  return database;
}

async function validateDatabaseFixture() {
  const result = await execute(process.execPath, [FIXTURE_VALIDATE_SCRIPT], {
    cwd: HARNESS_DIR,
  });
  if (result.exit_code !== 0) {
    throw taskError(
      `Task 02 fixture validation exited with code ${result.exit_code}: ${result.stderr.trim().slice(-3000)}`,
      'fixture_validation_failure',
      'invalid',
    );
  }
  return result.stdout;
}

async function waitForBackendHealthy() {
  const timeoutMs = 180_000;
  const startedAt = Date.now();
  let lastStatus = 'no response';
  while (Date.now() - startedAt < timeoutMs) {
    try {
      const response = await fetch(`${BASE_URL}/actuator/health`, {
        signal: AbortSignal.timeout(1000),
      });
      const body = await response.json();
      lastStatus = `${response.status} ${body.status ?? 'unknown'}`;
      if (response.ok && body.status === 'UP') {
        return;
      }
    } catch (error) {
      lastStatus = error.message;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw taskError(`Measured backend did not become healthy in ${timeoutMs}ms (${lastStatus}).`, 'backend_startup_failure');
}

async function verifyImageAndLimits(state, image) {
  const backend = await inspectContainer(BACKEND_CONTAINER_NAME);
  const database = await inspectContainer(DB_CONTAINER_NAME);
  assertContainerLimits(backend, PROTOCOL.resources.backend, 'Backend');
  assertContainerLimits(database, PROTOCOL.resources.postgres, 'PostgreSQL');
  if (backend.compose_project !== PROJECT_NAME || backend.compose_service !== BACKEND_SERVICE) {
    throw taskError('Measured backend container identity does not match the Task 03 Compose service.', 'container_identity_mismatch');
  }
  if (!backend.running || !database.running) {
    throw taskError('Backend and PostgreSQL must both be running before warmup.', 'container_not_running');
  }
  if (backend.image_id !== image.Id || backend.image_reference !== state.image) {
    throw taskError('Running backend image identifier does not match the selected immutable state image.', 'image_identity_mismatch');
  }
  if (image.Config?.Labels?.['org.opencontainers.image.revision'] !== state.commit) {
    throw taskError('Backend image revision label does not match the immutable state commit.', 'image_source_mismatch');
  }
  return { backend, database };
}

async function startMeasuredBackend(state, secrets) {
  await removeMeasuredBackend();
  try {
    const response = await fetch(`${BASE_URL}/actuator/health`, { signal: AbortSignal.timeout(500) });
    if (response) {
      throw taskError(`Port 8080 is already serving HTTP ${response.status}; refusing to use an unrelated backend.`, 'backend_port_occupied');
    }
  } catch (error) {
    if (error.classification) {
      throw error;
    }
  }

  const imageOutput = await run('docker', ['image', 'inspect', state.image]);
  const image = JSON.parse(imageOutput)[0];
  if (image.Config?.Labels?.['org.opencontainers.image.revision'] !== state.commit) {
    throw taskError(
      `${state.image} is not labeled with source revision ${state.commit}; run the build command first.`,
      'image_source_mismatch',
      'invalid',
    );
  }
  await runChecked('docker', composeArgs('--profile', 'measured', 'up', '-d', '--force-recreate', BACKEND_SERVICE), {
    env: {
      ...process.env,
      BACKEND_IMAGE: state.image,
      LINED_JWT_SECRET: secrets.jwtSecret,
      LINED_PASSWORD_RESET_TOKEN_SECRET: secrets.resetTokenSecret,
      LINED_RATE_LIMIT_KEY_SECRET: secrets.rateLimitKeySecret,
    },
  });
  await waitForBackendHealthy();
  const containers = await verifyImageAndLimits(state, image);
  return { image, containers };
}

async function restartDatabase() {
  await runChecked('docker', composeArgs('restart', DB_SERVICE));
  await runChecked('docker', composeArgs('up', '-d', '--wait', DB_SERVICE));
}

function initialManifest({ runId, slotId, attempt, phase, stateName, targetRps, configHash, fixtureChecksum, sequenceHash }) {
  const state = PROTOCOL.architecture_states[stateName];
  return {
    schema_version: 1,
    run_id: runId,
    run_slot: slotId,
    attempt,
    phase,
    state: stateName,
    state_commit_sha: state.commit,
    backend_image_reference: state.image,
    backend_image_id: null,
    fixture_checksum: fixtureChecksum,
    fixture_reference_checksum: PROTOCOL.fixture_reference.checksum,
    config_hash: configHash,
    request_sequence_sha256: sequenceHash,
    target_rps: targetRps,
    observed_rps: null,
    arrival_rate_plan: null,
    warmup_start_utc: null,
    warmup_end_utc: null,
    measurement_start_utc: null,
    measurement_end_utc: null,
    scheduled_arrival_seconds: null,
    cpu_counter_elapsed_seconds: null,
    endpoints: null,
    attempted_requests: null,
    successful_requests: null,
    failed_requests: null,
    failed_request_rate_pct: null,
    dropped_iterations: null,
    completed_iterations: null,
    backend_cpu_delta_s: null,
    db_cpu_delta_s: null,
    cpu_counter_boundaries: null,
    vu_utilization: null,
    generator_health: null,
    environment: null,
    warmup_evidence: null,
    measurement_evidence: null,
    validity: 'in_progress',
    failure_classification: null,
    failure_reason: null,
    created_at_utc: new Date().toISOString(),
    completed_at_utc: null,
  };
}

async function runPhaseAndSummarize({
  phase,
  durationSeconds,
  targetRps,
  requestTimeoutMs,
  gracefulStopSeconds,
  workloadFile,
  directory,
  afterK6Exit,
}) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const result = await runK6({
    phase,
    targetRps,
    durationSeconds,
    requestTimeoutMs,
    gracefulStopSeconds,
    workloadFile,
    directory,
    afterExit: afterK6Exit,
  });
  if (result.exit_code !== 0) {
    throw taskError(
      `k6 ${phase} exited with code ${result.exit_code ?? 'unknown'}${result.signal ? ` (${result.signal})` : ''}.`,
      'k6_process_failure',
    );
  }
  if (!fs.existsSync(result.summary_path)) {
    throw taskError(`k6 ${phase} did not write its summary file.`, 'k6_summary_missing');
  }
  const summary = loadJson(result.summary_path);
  const evidence = await rawEndpointEvidence(result.raw_path, phase);
  return {
    result,
    summary,
    counts: summaryCounts(summary, evidence, phase, durationSeconds, targetRps),
    timeline: evidence.timeline,
    raw_evidence: evidence,
    raw_path: result.raw_path,
    summary_path: result.summary_path,
  };
}

function requestAuthOrFixtureFailures(counts) {
  return Object.values(counts.endpoints)
    .reduce((total, endpoint) => total + endpoint.auth_or_fixture_failures, 0);
}

function endpointResults(counts) {
  const expected = counts.expected_requests_per_endpoint;
  return Object.fromEntries(Object.entries(counts.endpoints).map(([endpoint, values]) => [endpoint, {
    ...values,
    expected_attempts: expected,
    arrival_schedule_sustained: endpointArrivalCountSustained(values.attempted_requests, expected),
  }]));
}

function boundaryPolicy(kind) {
  const requestTimeoutMs = kind === 'smoke'
    ? PROTOCOL.smoke.request_timeout_ms
    : PROTOCOL.run_protocol.http_timeout_ms;
  const drainSeconds = kind === 'smoke'
    ? PROTOCOL.smoke.graceful_drain_seconds
    : PROTOCOL.run_protocol.graceful_drain_seconds;
  const warmupSeconds = phaseDurations(kind).warmup;
  return {
    database_preparation: 'Reuse the validated Task 02 fixture; restart PostgreSQL once before every run; verify the canonical checksum before restart.',
    backend_preparation: 'Recreate one measured backend container for every run and wait for the authenticated API image to become healthy.',
    cache_preparation: `Run a separate ${warmupSeconds}-second constant-arrival-rate warmup after each fresh backend and database restart.`,
    measurement: 'Start cumulative CPU counters immediately before the measurement k6 process; stop arrivals after the fixed window and allow at most five seconds for in-flight HTTP requests to finish.',
    drain: `One HTTP request per iteration, ${requestTimeoutMs}ms request timeout, ${drainSeconds}s gracefulStop. CPU end counters are sampled after k6 exits and therefore include the bounded drain.`,
    input_sequence: 'Each endpoint scenario starts from lobby 1 and advances through the same sorted 1,000 lobby-owner sequence; the sequence restarts at index 0 for every phase and run.',
  };
}

function assertApprovedEnvironment(host, dockerDesktop) {
  const chip = String(host.chip ?? '');
  const model = String(host.model ?? '');
  const hostMatches = host.platform === 'darwin'
    && /MacBook\s*Pro|MacBookPro/i.test(model)
    && /M1\s*Pro/i.test(chip)
    && host.logical_cpu_cores === PROTOCOL.resources.host.cpu_cores
    && host.physical_memory_bytes === PROTOCOL.resources.host.memory_bytes;
  const dockerMatches = dockerDesktop.cpu_cores === PROTOCOL.resources.docker_desktop.cpu_cores
    && dockerDesktop.memory_bytes === PROTOCOL.resources.docker_desktop.memory_bytes;
  if (!hostMatches || !dockerMatches) {
    throw taskError(
      `Formal calibration requires the approved host and Docker Desktop allocation. `
        + `Observed host=${JSON.stringify(host)} Docker=${JSON.stringify(dockerDesktop)}.`,
      'approved_environment_mismatch',
      'invalid',
    );
  }
}

function phaseDurations(kind) {
  if (kind === 'smoke') {
    return {
      warmup: PROTOCOL.smoke.warmup_seconds,
      measurement: PROTOCOL.smoke.measurement_seconds,
      requestTimeoutMs: PROTOCOL.smoke.request_timeout_ms,
      gracefulDrainSeconds: PROTOCOL.smoke.graceful_drain_seconds,
    };
  }
  return {
    warmup: PROTOCOL.run_protocol.warmup_seconds,
    measurement: PROTOCOL.run_protocol.measurement_seconds,
    requestTimeoutMs: PROTOCOL.run_protocol.http_timeout_ms,
    gracefulDrainSeconds: PROTOCOL.run_protocol.graceful_drain_seconds,
  };
}

function runConfigHash(targetRps, kind) {
  const durations = phaseDurations(kind);
  return computeConfigHash(targetRps, {
    run_kind: kind,
    warmup_seconds: durations.warmup,
    measurement_seconds: durations.measurement,
    request_timeout_ms: durations.requestTimeoutMs,
    graceful_drain_seconds: durations.gracefulDrainSeconds,
  }).toString('hex');
}

function expectedRunIdentity({ phase, stateName, targetRps, kind, fixtureManifest }) {
  const state = PROTOCOL.architecture_states[stateName];
  const durations = phaseDurations(kind);
  return {
    phase,
    target_rps: targetRps,
    config_hash: runConfigHash(targetRps, kind),
    state: stateName,
    state_commit_sha: state.commit,
    backend_image_reference: state.image,
    fixture_checksum: fixtureManifest.checksum,
    fixture_reference_checksum: PROTOCOL.fixture_reference.checksum,
    request_sequence_sha256: requestSequenceHash(fixtureManifest),
    run_kind: kind,
    scheduled_arrival_seconds: durations.measurement,
    boundary_policy: boundaryPolicy(kind),
  };
}

export async function runExperiment({
  runId,
  slotId,
  attempt,
  phase,
  stateName,
  targetRps,
  kind = 'formal',
  requireApprovedEnvironment = false,
  repeatReason = null,
}) {
  ensureOutputDirectory();
  const state = PROTOCOL.architecture_states[stateName];
  if (!state) {
    throw new Error(`Unknown architecture state ${stateName}.`);
  }
  const runDirectory = path.join(OUTPUT_DIR, 'runs', phase, runId);
  fs.mkdirSync(runDirectory, { recursive: true, mode: 0o700 });
  const fixtureChecksum = fs.existsSync(WORKLOAD_MANIFEST_PATH)
    ? loadJson(WORKLOAD_MANIFEST_PATH).checksum ?? null
    : null;
  const sequenceHash = fs.existsSync(WORKLOAD_MANIFEST_PATH)
    ? requestSequenceHash(loadJson(WORKLOAD_MANIFEST_PATH))
    : null;
  const durations = phaseDurations(kind);
  const configHash = runConfigHash(targetRps, kind);
  const manifest = initialManifest({
    runId,
    slotId,
    attempt,
    phase,
    stateName,
    targetRps,
    configHash,
    fixtureChecksum,
    sequenceHash,
  });
  manifest.repeat_reason = repeatReason;
  manifest.boundary_policy = boundaryPolicy(kind);
  manifest.run_kind = kind;
  if (kind === 'diagnostic') {
    manifest.evidence_type = 'diagnostic_only';
    manifest.scientific_measurement = false;
  }
  writeJson(path.join(runDirectory, 'manifest.json'), manifest);
  let workloadFile = null;
  let activitySampler = null;

  try {
    const { manifest: fixture, secrets } = ensureFixture();
    if (fixture.checksum !== manifest.fixture_checksum) {
      throw taskError('Fixture manifest changed while starting the run.', 'fixture_changed', 'invalid');
    }

    const host = await readHostConfiguration();
    const dockerDesktop = await readDockerDesktopResources();
    if (requireApprovedEnvironment) {
      assertApprovedEnvironment(host, dockerDesktop);
    }
    manifest.environment = { host, docker_desktop: dockerDesktop };
    writeJson(path.join(runDirectory, 'manifest.json'), manifest);

    console.log(`Preparing ${phase} run ${runId} for ${stateName} at ${targetRps} aggregate RPS.`);
    await stopFixtureBackend();
    await ensureDatabase();
    await validateDatabaseFixture();
    await restartDatabase();
    const started = await startMeasuredBackend(state, secrets);
    manifest.backend_image_id = started.image.Id;
    manifest.backend_resources = started.containers.backend;
    manifest.database_resources = started.containers.database;
    manifest.environment.tool_versions = await readRuntimeVersions();
    writeJson(path.join(runDirectory, 'manifest.json'), manifest);

    if (kind === 'diagnostic') {
      manifest.diagnostic_query_plans = await captureDiagnosticQueryPlans(runDirectory);
      writeJson(path.join(runDirectory, 'manifest.json'), manifest);
    }

    const sequencePath = path.join(runDirectory, 'request-sequence.json');
    const sequence = fixture.workload
      .map((entry) => ({ lobby_id: entry.lobbyId, user_id: entry.ownerId }))
      .sort((left, right) => left.lobby_id - right.lobby_id);
    writeJson(sequencePath, {
      window: fixture.window,
      request_sequence: sequence,
      sha256: sequenceHash,
      selection: 'lobby owner, sorted by lobby id, modulo sequence length',
    });
    workloadFile = writeK6Workload({ manifest: fixture, secrets, directory: runDirectory });

    const ratePlan = {
      ...scenarioArrivalPlan(targetRps),
      scenario_start_offset_ms: scenarioStartOffsetMs(targetRps),
      scenario_duration_seconds: durations.measurement - scenarioStartOffsetMs(targetRps) / 1000,
    };
    manifest.arrival_rate_plan = ratePlan;
    manifest.warmup_start_utc = new Date().toISOString();
    const warmup = await runPhaseAndSummarize({
      phase: 'warmup',
      durationSeconds: durations.warmup,
      targetRps,
      requestTimeoutMs: durations.requestTimeoutMs,
      gracefulStopSeconds: durations.gracefulDrainSeconds,
      workloadFile,
      directory: path.join(runDirectory, 'warmup'),
    });
    manifest.warmup_end_utc = new Date().toISOString();
    manifest.warmup_evidence = {
      summary_path: path.relative(OUTPUT_DIR, warmup.summary_path),
      raw_path: path.relative(OUTPUT_DIR, warmup.raw_path),
      attempted_requests: warmup.counts.attempted_requests,
      successful_requests: warmup.counts.successful_requests,
      failed_requests: warmup.counts.failed_requests,
      dropped_iterations: warmup.counts.dropped_iterations,
      endpoints: warmup.counts.endpoints,
    };
    writeJson(path.join(runDirectory, 'manifest.json'), manifest);
    const warmupEvidenceComplete = Object.values(warmup.counts.endpoints).every((endpoint) =>
      endpoint.response_time_ms.count === endpoint.attempted_requests
        && Number.isFinite(endpoint.response_time_ms.p95));
    if (requestAuthOrFixtureFailures(warmup.counts) > 0) {
      throw taskError(
        'Warmup observed 401/403/404 responses; authentication or fixture membership is invalid.',
        'authentication_or_fixture_failure',
        'invalid',
      );
    }
    if (!warmupEvidenceComplete) {
      throw taskError('Warmup endpoint latency summaries are missing tagged response samples.', 'measurement_evidence_incomplete', 'invalid');
    }

    const rate = targetRps / 2;
    const expectedPerEndpoint = rate * durations.measurement;
    if (!Number.isInteger(expectedPerEndpoint)) {
      throw taskError('The measurement duration does not produce a whole 50/50 request count.', 'invalid_rate_plan', 'invalid');
    }
    const counterStart = await collectContainerCounters();
    manifest.measurement_start_utc = counterStart.backend.cpu.read_at_utc < counterStart.postgres.cpu.read_at_utc
      ? counterStart.backend.cpu.read_at_utc
      : counterStart.postgres.cpu.read_at_utc;
    manifest.scheduled_arrival_seconds = durations.measurement;
    writeJson(path.join(runDirectory, 'manifest.json'), manifest);

    if (kind === 'diagnostic') {
      activitySampler = startPostgresActivitySampler(runDirectory);
      manifest.diagnostic_activity_path = path.relative(OUTPUT_DIR, activitySampler.outputPath);
    }

    let counterEnd;
    let counterError = null;
    const measurement = await runPhaseAndSummarize({
      phase: 'measurement',
      durationSeconds: durations.measurement,
      targetRps,
      requestTimeoutMs: durations.requestTimeoutMs,
      gracefulStopSeconds: durations.gracefulDrainSeconds,
      workloadFile,
      directory: path.join(runDirectory, 'measurement'),
      afterK6Exit: async () => {
        try {
          counterEnd = await collectContainerCounters({ allowStopped: true });
        } catch (error) {
          counterError = error.message;
        } finally {
          await activitySampler?.stop();
        }
      },
    });
    await activitySampler?.stop();
    manifest.measurement_end_utc = new Date().toISOString();
    manifest.measurement_evidence = {
      summary_path: path.relative(OUTPUT_DIR, measurement.summary_path),
      raw_path: path.relative(OUTPUT_DIR, measurement.raw_path),
      endpoints: measurement.counts.endpoints,
      attempted_requests: measurement.counts.attempted_requests,
      successful_requests: measurement.counts.successful_requests,
      failed_requests: measurement.counts.failed_requests,
      dropped_iterations: measurement.counts.dropped_iterations,
      completed_iterations: measurement.counts.completed_iterations,
      request_timeline: measurement.timeline,
      k6_test_run_duration_ms: measurement.summary.state?.testRunDurationMs ?? null,
      k6_process_exit_code: measurement.result.exit_code,
      k6_host_cpu_percent: measurement.result.host_cpu_percent,
    };

    if (counterEnd) {
      const backendCpu = cpuDelta(counterStart.backend, counterEnd.backend);
      const postgresCpu = cpuDelta(counterStart.postgres, counterEnd.postgres);
      manifest.measurement_end_utc = backendCpu.end.read_at_utc > postgresCpu.end.read_at_utc
        ? backendCpu.end.read_at_utc
        : postgresCpu.end.read_at_utc;
      manifest.cpu_counter_boundaries = { backend: backendCpu, postgres: postgresCpu };
      manifest.backend_cpu_delta_s = backendCpu.delta_cpu_seconds;
      manifest.db_cpu_delta_s = postgresCpu.delta_cpu_seconds;
      manifest.cpu_counter_elapsed_seconds = {
        backend: backendCpu.elapsed_seconds,
        postgres: postgresCpu.elapsed_seconds,
      };
    }

    const counts = measurement.counts;
    const expectedAttempts = expectedPerEndpoint;
    const latencyEvidenceConsistent = Object.values(counts.endpoints).every((endpoint) =>
      endpoint.response_time_ms.count === endpoint.attempted_requests
        && Number.isFinite(endpoint.response_time_ms.p95));
    const scheduleSustained = arrivalScheduleSustained([
      counts.endpoints.conflicts.attempted_requests,
      counts.endpoints.free_slots.attempted_requests,
    ], expectedAttempts, counts.dropped_iterations);
    manifest.observed_rps = durations.measurement > 0
      ? counts.attempted_requests / durations.measurement
      : null;
    manifest.endpoints = endpointResults(counts);
    manifest.attempted_requests = counts.attempted_requests;
    manifest.successful_requests = counts.successful_requests;
    manifest.failed_requests = counts.failed_requests;
    manifest.failed_request_rate_pct = counts.failed_request_rate_pct;
    manifest.dropped_iterations = counts.dropped_iterations;
    manifest.completed_iterations = counts.completed_iterations;
    manifest.vu_utilization = counts.vus;
    manifest.generator_health = {
      process_exit_code: measurement.result.exit_code,
      schedule_sustained: scheduleSustained,
      expected_requests_per_endpoint: expectedAttempts,
      actual_requests_per_endpoint: {
        conflicts: counts.endpoints.conflicts.attempted_requests,
        free_slots: counts.endpoints.free_slots.attempted_requests,
      },
      dropped_iterations: counts.dropped_iterations,
      k6_completed_iterations: counts.completed_iterations,
      vus: counts.vus,
      host_k6_process_cpu_percent: measurement.result.host_cpu_percent,
    };
    manifest.measurement_response_duration_ms = {
      conflicts: counts.endpoints.conflicts.response_time_ms,
      free_slots: counts.endpoints.free_slots.response_time_ms,
    };
    manifest.http_auth_or_fixture_failures = Object.values(counts.endpoints)
      .reduce((total, endpoint) => total + endpoint.auth_or_fixture_failures, 0);
    manifest.response_structure_failures = Object.values(counts.endpoints)
      .reduce((total, endpoint) => total + endpoint.response_structure_failures, 0);
    manifest.boundary_validation = {
      measurement_arrival_window_seconds: durations.measurement,
      counter_elapsed_seconds: manifest.cpu_counter_elapsed_seconds,
      http_attempt_timeline: measurement.timeline,
      within_expected_drain_bound: manifest.cpu_counter_elapsed_seconds
        ? Object.values(manifest.cpu_counter_elapsed_seconds)
          .every((seconds) => seconds >= durations.measurement
            && seconds <= durations.measurement + durations.gracefulDrainSeconds + 15)
        : false,
    };

    const authenticationFailures = manifest.http_auth_or_fixture_failures
      + requestAuthOrFixtureFailures(warmup.counts);
    const evidenceConsistent = Object.values(counts.endpoints).every((endpoint) =>
      endpoint.attempted_requests === endpoint.successful_requests + endpoint.failed_requests)
      && latencyEvidenceConsistent;
    const backendEnd = counterEnd?.backend;
    const databaseEnd = counterEnd?.postgres;
    const counterMonotonic = manifest.cpu_counter_boundaries?.backend.delta_cpu_seconds >= 0
      && manifest.cpu_counter_boundaries?.postgres.delta_cpu_seconds >= 0;
    if (authenticationFailures > 0) {
      manifest.validity = 'invalid';
      manifest.failure_classification = 'authentication_or_fixture_failure';
      manifest.failure_reason = `${authenticationFailures} 401/403/404 response(s) indicate invalid fixture credentials or membership.`;
    } else if (!evidenceConsistent) {
      manifest.validity = 'invalid';
      manifest.failure_classification = 'measurement_evidence_incomplete';
      manifest.failure_reason = 'Per-endpoint raw attempt, success, and failure counts do not reconcile.';
    } else if (
      counterError
      || !counterMonotonic
      || !Number.isFinite(manifest.backend_cpu_delta_s)
      || !Number.isFinite(manifest.db_cpu_delta_s)
    ) {
      const architectureStopped = backendEnd && (!backendEnd.running || backendEnd.oom_killed);
      manifest.validity = 'invalid';
      manifest.failure_classification = architectureStopped
        ? 'architecture_degradation_counter_unavailable'
        : 'measurement_infrastructure_failure';
      manifest.failure_reason = counterError ?? 'CPU counters were missing, non-monotonic, or unavailable.';
    } else if (manifest.backend_resources?.id !== backendEnd?.id
      || manifest.database_resources?.id !== databaseEnd?.id) {
      manifest.validity = 'infrastructure_failure';
      manifest.failure_classification = 'container_identity_changed';
      manifest.failure_reason = 'A measured container was replaced during the measurement window.';
    } else if (!scheduleSustained) {
      manifest.validity = 'invalid';
      manifest.failure_classification = 'generator_schedule_not_sustained';
      manifest.failure_reason = 'The k6 generator did not execute the complete 50/50 offered request schedule without dropped iterations.';
    } else if (!manifest.boundary_validation.within_expected_drain_bound) {
      manifest.validity = 'invalid';
      manifest.failure_classification = 'measurement_boundary_invalid';
      manifest.failure_reason = 'Container CPU counters did not cover the arrival window and bounded drain.';
    } else {
      manifest.validity = 'valid';
      manifest.failure_classification = 'measured_architecture_outcome';
      manifest.failure_reason = null;
    }
    manifest.completed_at_utc = new Date().toISOString();
    if (kind === 'diagnostic') {
      manifest.diagnostic_logs = await captureDiagnosticLogs(
        manifest.started_at_utc ?? manifest.warmup_start_utc,
        manifest.completed_at_utc,
        runDirectory,
      );
      manifest.diagnostic_notice = 'Diagnostic-only evidence; never a calibration or scientific result.';
    }
    writeJson(path.join(runDirectory, 'manifest.json'), manifest);
    return manifest;
  } catch (error) {
    manifest.validity = error.validity ?? 'infrastructure_failure';
    manifest.failure_classification = error.classification ?? 'orchestration_failure';
    manifest.failure_reason = error.message;
    manifest.completed_at_utc = new Date().toISOString();
    writeJson(path.join(runDirectory, 'manifest.json'), manifest);
    return manifest;
  } finally {
    await activitySampler?.stop();
    removeK6Workload(workloadFile);
  }
}

async function imageState(sourceSha, imageName, buildContext) {
  const build = await execute('docker', [
    'build',
    '--platform', PLATFORM,
    '--label', `org.opencontainers.image.revision=${sourceSha}`,
    '--tag', imageName,
    '--file', 'Dockerfile',
    '.',
  ], { cwd: buildContext });
  if (build.exit_code !== 0) {
    throw new Error(`docker build failed for ${sourceSha}: ${build.stderr.trim().slice(-3000)}`);
  }
  const inspection = await run('docker', ['image', 'inspect', imageName]);
  const image = JSON.parse(inspection)[0];
  const revision = image.Config?.Labels?.['org.opencontainers.image.revision'];
  if (revision !== sourceSha) {
    throw new Error(`Built image ${imageName} has revision label ${revision ?? '(missing)'}.`);
  }
  return {
    source_commit_sha: sourceSha,
    image_reference: imageName,
    image_id: image.Id,
    platform: `${image.Os}/${image.Architecture}`,
    size_bytes: image.Size,
  };
}

async function archiveBackendSource(commit, directory) {
  const archive = spawn('git', ['archive', commit, 'backend/lined'], {
    cwd: REPO_DIR,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const extract = spawn('tar', ['-x', '-C', directory], {
    stdio: ['pipe', 'inherit', 'inherit'],
  });
  archive.stdout.pipe(extract.stdin);
  const outcomes = await Promise.all([
    new Promise((resolve, reject) => {
      archive.on('error', reject);
      archive.on('close', (code) => resolve(code));
    }),
    new Promise((resolve, reject) => {
      extract.on('error', reject);
      extract.on('close', (code) => resolve(code));
    }),
  ]);
  if (outcomes.some((code) => code !== 0)) {
    throw new Error(`Could not archive source snapshot ${commit}.`);
  }
}

export async function buildAllImages() {
  ensureOutputDirectory();
  const results = {};
  for (const [stateName, state] of Object.entries(PROTOCOL.architecture_states)) {
    console.log(`Building ${stateName} from immutable source ${state.commit}...`);
    await run('git', ['cat-file', '-e', `${state.commit}^{commit}`], { cwd: REPO_DIR });
    const temporaryDirectory = await fs.promises.mkdtemp(path.join(OUTPUT_DIR, '.source-'));
    try {
      await archiveBackendSource(state.commit, temporaryDirectory);
      const context = path.join(temporaryDirectory, 'backend', 'lined');
      results[stateName] = await imageState(state.commit, state.image, context);
      console.log(`${stateName} image ${results[stateName].image_id}`);
    } finally {
      fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  }
  const result = {
    built_at_utc: new Date().toISOString(),
    platform: PLATFORM,
    images: results,
  };
  writeJson(path.join(OUTPUT_DIR, 'built-images.json'), result);
  return result;
}

function candidateFromRun(manifest) {
  const endpointP95 = manifest.measurement_response_duration_ms ?? {};
  const cpu = manifest.cpu_counter_boundaries ?? {};
  const values = {
    target_rps: manifest.target_rps,
    endpoint_p95_ms: {
      conflicts: endpointP95.conflicts?.p95 ?? null,
      free_slots: endpointP95.free_slots?.p95 ?? null,
    },
    failed_request_rate_pct: manifest.failed_request_rate_pct,
    container_cpu_utilization_pct: {
      backend: cpu.backend?.mean_utilization_pct ?? null,
      postgres: cpu.postgres?.mean_utilization_pct ?? null,
    },
    dropped_iterations: manifest.dropped_iterations,
    generator_schedule_sustained: manifest.generator_health?.schedule_sustained === true,
    validity: manifest.validity,
    run_id: manifest.run_id,
    evidence_path: path.relative(OUTPUT_DIR, path.join(OUTPUT_DIR, 'runs', manifest.phase, manifest.run_id, 'manifest.json')),
  };
  return values;
}

function latestValidAttempt(phase, slotId) {
  const runsDirectory = path.join(OUTPUT_DIR, 'runs', phase);
  if (!fs.existsSync(runsDirectory)) {
    return null;
  }
  const manifests = fs.readdirSync(runsDirectory)
    .filter((entry) => entry.startsWith(slotId))
    .map((entry) => path.join(runsDirectory, entry, 'manifest.json'))
    .filter((file) => fs.existsSync(file))
    .map((file) => loadJson(file))
    .filter((manifest) => manifest.run_slot === slotId);
  return manifests.sort((left, right) => right.attempt - left.attempt)[0] ?? null;
}

function nextAttempt(phase, slotId, expectedIdentity) {
  return nextAttemptPlan(latestValidAttempt(phase, slotId), expectedIdentity);
}

export function assertCalibrationResultFileResumable(resultsPath, resume) {
  const existingResult = fs.existsSync(resultsPath) ? loadJson(resultsPath) : null;
  assertCalibrationResultResumable(existingResult, resume);
  return existingResult;
}

function assertCalibrationCandidate(manifest) {
  if (manifest.validity !== 'valid') {
    throw new Error(`Calibration run ${manifest.run_id} is ${manifest.validity}: ${manifest.failure_reason}`);
  }
}

export async function runCalibration({ resume = false, requireApprovedEnvironment = true } = {}) {
  ensureOutputDirectory();
  const resultsPath = path.join(OUTPUT_DIR, 'calibration', 'result.json');
  fs.mkdirSync(path.dirname(resultsPath), { recursive: true, mode: 0o700 });
  assertCalibrationResultFileResumable(resultsPath, resume);

  const fixture = ensureFixture().manifest;
  const runPlan = PROTOCOL.calibration.aggregate_rates_rps.map((rate) => {
    const slotId = `calibration-S0-rps-${rate}`;
    const expectedIdentity = expectedRunIdentity({
      phase: 'calibration',
      stateName: PROTOCOL.calibration.state,
      targetRps: rate,
      kind: 'formal',
      fixtureManifest: fixture,
    });
    return { rate, slotId, attempt: nextAttempt('calibration', slotId, expectedIdentity) };
  });
  const mismatchedRun = runPlan.find(({ attempt }) => attempt.mismatched_fields?.length > 0);
  if (mismatchedRun) {
    throw new Error(
      `Calibration evidence for ${mismatchedRun.rate} RPS uses a different configuration `
        + `(${mismatchedRun.attempt.mismatched_fields.join(', ')}). Preserve it and use a new, `
        + 'explicitly identified --amendment <id>.',
    );
  }

  const candidates = [];
  for (const { rate, slotId, attempt } of runPlan) {
    let manifest = attempt.previous;
    if (attempt.skip) {
      console.log(`Reusing valid calibration evidence for ${rate} RPS (${manifest.run_id}).`);
    } else {
      if (attempt.previous && !resume) {
        throw new Error(
          `Calibration slot ${slotId} has an incomplete prior attempt; use --resume to preserve it and continue.`,
        );
      }
      const runId = `${slotId}-attempt-${attempt.attempt}`;
      manifest = await runExperiment({
        runId,
        slotId,
        attempt: attempt.attempt,
        phase: 'calibration',
        stateName: PROTOCOL.calibration.state,
        targetRps: rate,
        requireApprovedEnvironment,
        repeatReason: attempt.repeatReason ?? null,
      });
      assertCalibrationCandidate(manifest);
    }
    candidates.push(candidateFromRun(manifest));
  }

  const thresholds = PROTOCOL.calibration.thresholds;
  const complete = candidates.length === PROTOCOL.calibration.aggregate_rates_rps.length
    && candidates.every((candidate) => candidate.validity === 'valid');
  const passing = candidates.filter((candidate) => calibrationCandidatePasses(candidate, thresholds));
  const selectedRate = complete ? selectCalibrationRate(candidates, thresholds) : null;
  const result = {
    schema_version: 1,
    phase: 'calibration',
    state: PROTOCOL.calibration.state,
    fixture_reference_checksum: PROTOCOL.fixture_reference.checksum,
    thresholds,
    tested_rates_rps: PROTOCOL.calibration.aggregate_rates_rps,
    candidates,
    complete,
    selected_aggregate_rps: selectedRate,
    decision: selectedRate === null
      ? (complete ? 'no_candidate_passed' : 'incomplete_invalid_candidate_evidence')
      : (selectedRate === 400 ? '400_is_highest_tested_passing_rate_not_system_maximum' : 'highest_tested_passing_rate'),
    generated_at_utc: new Date().toISOString(),
  };
  assertCalibrationResultFileResumable(resultsPath, resume);
  writeJson(resultsPath, result);
  if (!complete) {
    throw new Error('Calibration evidence is incomplete. Existing run evidence was retained; rerun with --resume.');
  }
  if (selectedRate === null) {
    console.error('No tested rate passed. Evidence is saved; thresholds and dataset remain unchanged.');
    return result;
  }

  const frozen = {
    schema_version: 1,
    selected_aggregate_rps: selectedRate,
    source_result_sha256: createHash('sha256').update(fs.readFileSync(resultsPath)).digest('hex'),
    fixture_reference_checksum: PROTOCOL.fixture_reference.checksum,
    config_hash: computeConfigHash(selectedRate, {
      run_kind: 'formal',
      warmup_seconds: PROTOCOL.run_protocol.warmup_seconds,
      measurement_seconds: PROTOCOL.run_protocol.measurement_seconds,
    }).toString('hex'),
    frozen_at_utc: new Date().toISOString(),
    note: selectedRate === 400
      ? '400 RPS is the highest tested passing rate, not a maximum-capacity claim.'
      : 'Selected as the highest tested rate satisfying every approved calibration condition.',
  };
  writeJson(path.join(path.dirname(resultsPath), 'frozen-config.json'), frozen);
  return result;
}

export async function runCalibrationAmendment({
  amendment = 'A1',
  resume = false,
  requireApprovedEnvironment = true,
} = {}) {
  const amendmentProtocol = PROTOCOL.calibration_amendments?.[amendment];
  if (!amendmentProtocol?.owner_approval || !Array.isArray(amendmentProtocol.aggregate_rates_rps)) {
    throw new Error(`Calibration amendment ${amendment} is not explicitly approved in the protocol.`);
  }
  const originalResultPath = path.join(OUTPUT_DIR, 'calibration', 'result.json');
  if (!fs.existsSync(originalResultPath)) {
    throw new Error('The original formal calibration result is required before an amendment can run.');
  }
  const originalResult = loadJson(originalResultPath);
  if (!originalResult.complete || originalResult.state !== PROTOCOL.calibration.state) {
    throw new Error('The original calibration must be complete and for S0 before amendment runs.');
  }
  const originalResultSha256 = createHash('sha256')
    .update(fs.readFileSync(originalResultPath))
    .digest('hex');
  const amendmentDirectory = path.join(OUTPUT_DIR, 'calibration', 'amendments', amendment);
  const resultsPath = path.join(amendmentDirectory, 'result.json');
  const phase = `calibration-amendment-${amendment}`;
  fs.mkdirSync(amendmentDirectory, { recursive: true, mode: 0o700 });
  const existingResult = fs.existsSync(resultsPath) ? loadJson(resultsPath) : null;
  if (existingResult?.complete) {
    if (!resume) {
      throw new Error(`Calibration amendment ${amendment} already has a complete result; use --resume to verify it.`);
    }
    if (existingResult.original_result_sha256 !== originalResultSha256) {
      throw new Error(`Calibration amendment ${amendment} references a different original result; preserve it and use a new amendment id.`);
    }
    const completedEvidenceMatchesCurrent = amendmentProtocol.aggregate_rates_rps.every((rate) => {
      const slotId = `calibration-${amendment}-S0-rps-${rate}`;
      const expectedIdentity = expectedRunIdentity({
        phase,
        stateName: PROTOCOL.calibration.state,
        targetRps: rate,
        kind: 'formal',
        fixtureManifest: ensureFixture().manifest,
      });
      return nextAttempt(phase, slotId, expectedIdentity).skip === true;
    });
    if (completedEvidenceMatchesCurrent) {
      return existingResult;
    }
    throw new Error(`Calibration amendment ${amendment} evidence no longer matches the current configuration; preserve it and use a new amendment id.`);
  }
  if (existingResult && !resume) {
    throw new Error(`Calibration amendment ${amendment} has prior evidence; use --resume to continue without replacing runs.`);
  }

  const fixture = ensureFixture().manifest;
  const runPlan = amendmentProtocol.aggregate_rates_rps.map((rate) => {
    const slotId = `calibration-${amendment}-S0-rps-${rate}`;
    const expectedIdentity = expectedRunIdentity({
      phase,
      stateName: PROTOCOL.calibration.state,
      targetRps: rate,
      kind: 'formal',
      fixtureManifest: fixture,
    });
    return { rate, slotId, attempt: nextAttempt(phase, slotId, expectedIdentity) };
  });
  const mismatchedRun = runPlan.find(({ attempt }) => attempt.mismatched_fields?.length > 0);
  if (mismatchedRun) {
    throw new Error(
      `Amendment ${amendment} evidence for ${mismatchedRun.rate} RPS uses a different `
        + `configuration (${mismatchedRun.attempt.mismatched_fields.join(', ')}). Preserve it `
        + 'and use a new amendment id.',
    );
  }

  const candidates = [];
  for (const { rate, slotId, attempt } of runPlan) {
    let manifest = attempt.previous;
    if (attempt.skip) {
      console.log(`Reusing valid ${amendment} calibration evidence for ${rate} RPS (${manifest.run_id}).`);
    } else {
      if (attempt.previous && !resume) {
        throw new Error(`Amendment slot ${slotId} has prior evidence; use --resume to continue.`);
      }
      manifest = await runExperiment({
        runId: `${slotId}-attempt-${attempt.attempt}`,
        slotId,
        attempt: attempt.attempt,
        phase,
        stateName: PROTOCOL.calibration.state,
        targetRps: rate,
        kind: 'formal',
        requireApprovedEnvironment,
        repeatReason: attempt.repeatReason ?? null,
      });
      assertCalibrationCandidate(manifest);
    }
    candidates.push(candidateFromRun(manifest));
  }

  const combinedCandidates = [...originalResult.candidates, ...candidates];
  const complete = originalResult.complete
    && candidates.length === amendmentProtocol.aggregate_rates_rps.length
    && candidates.every((candidate) => candidate.validity === 'valid');
  const thresholds = PROTOCOL.calibration.thresholds;
  const selectedRate = complete ? selectCalibrationRate(combinedCandidates, thresholds) : null;
  const result = {
    schema_version: 1,
    phase: 'calibration_amendment',
    amendment,
    owner_approval: amendmentProtocol.owner_approval,
    protocol_amendment: amendmentProtocol.protocol,
    state: PROTOCOL.calibration.state,
    fixture_reference_checksum: PROTOCOL.fixture_reference.checksum,
    original_result_path: path.relative(OUTPUT_DIR, originalResultPath),
    original_result_sha256: originalResultSha256,
    thresholds,
    original_tested_rates_rps: originalResult.tested_rates_rps,
    added_tested_rates_rps: amendmentProtocol.aggregate_rates_rps,
    tested_rates_rps: [...originalResult.tested_rates_rps, ...amendmentProtocol.aggregate_rates_rps]
      .sort((left, right) => left - right),
    original_candidates: originalResult.candidates,
    added_candidates: candidates,
    candidates: combinedCandidates,
    complete,
    selected_aggregate_rps: selectedRate,
    decision: selectedRate === null
      ? (complete ? 'no_candidate_passed' : 'incomplete_invalid_candidate_evidence')
      : 'highest_tested_passing_rate',
    generated_at_utc: new Date().toISOString(),
  };
  writeJson(resultsPath, result);
  if (!complete) {
    throw new Error(`Calibration amendment ${amendment} is incomplete; all prior evidence was retained. Resume after correction.`);
  }
  if (selectedRate === null) {
    console.error(`No tested rate passed amendment ${amendment}; thresholds and dataset remain unchanged.`);
    return result;
  }

  const frozenPath = path.join(OUTPUT_DIR, 'calibration', 'frozen-config.json');
  if (fs.existsSync(frozenPath)) {
    throw new Error('A frozen calibration already exists; refusing to replace its evidence link.');
  }
  const frozen = {
    schema_version: 1,
    selected_aggregate_rps: selectedRate,
    source_result_path: path.relative(OUTPUT_DIR, resultsPath),
    source_result_sha256: createHash('sha256').update(fs.readFileSync(resultsPath)).digest('hex'),
    fixture_reference_checksum: PROTOCOL.fixture_reference.checksum,
    config_hash: computeConfigHash(selectedRate, {
      run_kind: 'formal',
      warmup_seconds: PROTOCOL.run_protocol.warmup_seconds,
      measurement_seconds: PROTOCOL.run_protocol.measurement_seconds,
    }).toString('hex'),
    frozen_at_utc: new Date().toISOString(),
    note: 'Selected from the combined original calibration and approved amendment candidates.',
  };
  writeJson(frozenPath, frozen);
  return result;
}

export async function runDiagnostic({ targetRps = 25, requireApprovedEnvironment = true } = {}) {
  const timestamp = shellSafeTimestamp();
  const slotId = `diagnostic-S0-rps-${targetRps}-${timestamp}`;
  return runExperiment({
    runId: `${slotId}-attempt-1`,
    slotId,
    attempt: 1,
    phase: 'diagnostic',
    stateName: PROTOCOL.calibration.state,
    targetRps,
    kind: 'diagnostic',
    requireApprovedEnvironment,
  });
}

function loadFrozenConfig() {
  const frozenPath = path.join(OUTPUT_DIR, 'calibration', 'frozen-config.json');
  if (!fs.existsSync(frozenPath)) {
    throw new Error('Frozen calibration configuration is missing; run calibration successfully first.');
  }
  const frozen = loadJson(frozenPath);
  const resultPath = path.resolve(OUTPUT_DIR, frozen.source_result_path ?? 'calibration/result.json');
  if (!fs.existsSync(resultPath)) {
    throw new Error('The frozen calibration result referenced by the configuration is missing.');
  }
  const result = loadJson(resultPath);
  const resultHash = createHash('sha256').update(fs.readFileSync(resultPath)).digest('hex');
  const currentHash = computeConfigHash(frozen.selected_aggregate_rps, {
    run_kind: 'formal',
    warmup_seconds: PROTOCOL.run_protocol.warmup_seconds,
    measurement_seconds: PROTOCOL.run_protocol.measurement_seconds,
  }).toString('hex');
  if (!result.complete
    || result.selected_aggregate_rps !== frozen.selected_aggregate_rps
    || frozen.source_result_sha256 !== resultHash
    || frozen.fixture_reference_checksum !== PROTOCOL.fixture_reference.checksum
    || frozen.config_hash !== currentHash) {
    throw new Error('Frozen calibration, result, fixture, or harness configuration no longer matches. Recalibrate before repeated runs.');
  }
  return frozen;
}

export async function runRepeatedPhase({ phase, resume = false }) {
  if (!['pilot', 'main'].includes(phase)) {
    throw new Error('Repeated phase must be pilot or main.');
  }
  const frozen = loadFrozenConfig();
  const plan = [];
  if (phase === 'pilot') {
    for (let runNumber = 1; runNumber <= PROTOCOL.run_protocol.pilot_runs_per_state; runNumber += 1) {
      plan.push({ stateName: 'S0', runNumber, slotId: `pilot-S0-${String(runNumber).padStart(2, '0')}` });
    }
  } else {
    for (let block = 1; block <= PROTOCOL.run_protocol.main_runs_per_state; block += 1) {
      for (const stateName of PROTOCOL.run_protocol.main_state_order) {
        plan.push({
          stateName,
          runNumber: block,
          block,
          slotId: `main-${stateName}-${String(block).padStart(2, '0')}`,
        });
      }
    }
  }

  const completed = [];
  for (const entry of plan) {
    const expectedIdentity = expectedRunIdentity({
      phase,
      stateName: entry.stateName,
      targetRps: frozen.selected_aggregate_rps,
      kind: 'formal',
      fixtureManifest: ensureFixture().manifest,
    });
    const attempt = nextAttempt(phase, entry.slotId, expectedIdentity);
    if (attempt.skip) {
      console.log(`Skipping completed ${phase} slot ${entry.slotId} (${attempt.previous.run_id}).`);
      completed.push(attempt.previous);
      continue;
    }
    if (attempt.previous && !resume) {
      throw new Error(`Run slot ${entry.slotId} has an incomplete prior attempt; use --resume to continue.`);
    }
    const runId = `${entry.slotId}-attempt-${attempt.attempt}`;
    const manifest = await runExperiment({
      runId,
      slotId: entry.slotId,
      attempt: attempt.attempt,
      phase,
      stateName: entry.stateName,
      targetRps: frozen.selected_aggregate_rps,
      requireApprovedEnvironment: true,
      repeatReason: attempt.repeatReason ?? null,
    });
    manifest.run_order = completed.length + 1;
    manifest.block = entry.block ?? null;
    manifest.run_number_for_state = entry.runNumber;
    writeJson(path.join(OUTPUT_DIR, 'runs', phase, runId, 'manifest.json'), manifest);
    if (manifest.validity !== 'valid') {
      throw new Error(
        `${phase} stopped at ${runId} (${manifest.validity}: ${manifest.failure_reason}). `
          + 'Completed and failed run evidence is preserved; rerun with --resume after correction.',
      );
    }
    completed.push(manifest);
  }
  return {
    phase,
    target_rps: frozen.selected_aggregate_rps,
    planned_slots: plan.length,
    completed_slots: completed.length,
    run_order: completed.map((manifest, index) => ({ order: index + 1, run_id: manifest.run_id, state: manifest.state })),
  };
}

export async function runSmoke({ states = Object.keys(PROTOCOL.architecture_states) } = {}) {
  const results = [];
  for (const stateName of states) {
    if (!PROTOCOL.architecture_states[stateName]) {
      throw new Error(`Unknown architecture state ${stateName}.`);
    }
    const timestamp = shellSafeTimestamp();
    const slotId = `smoke-${stateName}-${timestamp}`;
    const manifest = await runExperiment({
      runId: `${slotId}-attempt-1`,
      slotId,
      attempt: 1,
      phase: 'smoke',
      stateName,
      targetRps: PROTOCOL.smoke.aggregate_rate_rps,
      kind: 'smoke',
    });
    results.push(manifest);
    const conflictsAttempts = manifest.endpoints?.conflicts?.attempted_requests;
    const freeSlotsAttempts = manifest.endpoints?.free_slots?.attempted_requests;
    const eachEndpoint = Number.isInteger(conflictsAttempts)
      && Number.isInteger(freeSlotsAttempts)
      && conflictsAttempts === freeSlotsAttempts;
    const boundaries = manifest.boundary_validation?.within_expected_drain_bound === true;
    const measuredResponsesValid = manifest.successful_requests === manifest.attempted_requests
      && manifest.failed_requests === 0
      && manifest.response_structure_failures === 0
      && manifest.http_auth_or_fixture_failures === 0;
    const warmupResponsesValid = manifest.warmup_evidence
      && manifest.warmup_evidence.successful_requests === manifest.warmup_evidence.attempted_requests
      && manifest.warmup_evidence.failed_requests === 0
      && Object.values(manifest.warmup_evidence.endpoints ?? {}).every((endpoint) =>
        endpoint.auth_or_fixture_failures === 0 && endpoint.response_structure_failures === 0);
    manifest.smoke_validation = {
      passed: manifest.validity === 'valid' && eachEndpoint && boundaries
        && measuredResponsesValid && warmupResponsesValid,
      successful_responses_only: measuredResponsesValid && warmupResponsesValid,
      exact_50_50_attempts: eachEndpoint,
      timing_boundaries_valid: boundaries,
    };
    writeJson(path.join(OUTPUT_DIR, 'runs', 'smoke', manifest.run_id, 'manifest.json'), manifest);
  }
  const summary = {
    label: 'SMOKE TEST ONLY — not a scientific experiment result',
    generated_at_utc: new Date().toISOString(),
    states: results.map((manifest) => ({
      state: manifest.state,
      state_commit_sha: manifest.state_commit_sha,
      image_id: manifest.backend_image_id,
      validity: manifest.validity,
      target_rps: manifest.target_rps,
      smoke_validation: manifest.smoke_validation,
      observed_rps: manifest.observed_rps,
      endpoint_attempts: Object.fromEntries(Object.entries(manifest.endpoints ?? {}).map(([endpoint, value]) => [endpoint, value.attempted_requests])),
      measurement_start_utc: manifest.measurement_start_utc,
      measurement_end_utc: manifest.measurement_end_utc,
      evidence_path: path.relative(OUTPUT_DIR, path.join(OUTPUT_DIR, 'runs', 'smoke', manifest.run_id, 'manifest.json')),
    })),
  };
  writeJson(path.join(OUTPUT_DIR, 'smoke', 'latest-summary.json'), summary);
  const failures = results.filter((manifest) => manifest.smoke_validation?.passed !== true);
  if (failures.length > 0) {
    throw new Error(
      `Smoke checks failed for ${failures.map((manifest) => manifest.state).join(', ')}. `
        + 'See output/smoke/latest-summary.json and each preserved run manifest.',
    );
  }
  return summary;
}
