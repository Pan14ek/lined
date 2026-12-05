import http from 'k6/http';
import exec from 'k6/execution';
import { check } from 'k6';
import { Counter, Trend } from 'k6/metrics';

const workload = JSON.parse(open(__ENV.WORKLOAD_FILE));
const phase = __ENV.PHASE;
const targetRps = Number(__ENV.TARGET_RPS);
const duration = __ENV.DURATION;
const timeoutMs = Number(__ENV.REQUEST_TIMEOUT_MS || 4000);

if (!['warmup', 'measurement'].includes(phase)) {
  throw new Error('PHASE must be warmup or measurement');
}
if (!Number.isInteger(targetRps) || targetRps < 1) {
  throw new Error('TARGET_RPS must be a positive integer');
}
if (!duration || !Array.isArray(workload.workload) || workload.workload.length === 0) {
  throw new Error('A duration and non-empty workload file are required');
}

const oddRate = targetRps % 2 !== 0;
const perScenarioRate = oddRate ? targetRps : targetRps / 2;
const timeUnit = oddRate ? '2s' : '1s';
const arrivalStartOffsetMs = Number(__ENV.ARRIVAL_START_OFFSET_MS);

if (!Number.isInteger(arrivalStartOffsetMs) || arrivalStartOffsetMs < 1) {
  throw new Error('ARRIVAL_START_OFFSET_MS must be a positive integer');
}

const attempts = new Counter('request_attempts');
const successes = new Counter('request_successes');
const failures = new Counter('request_failures');
const authFixtureFailures = new Counter('auth_or_fixture_failures');
const responseStructureFailures = new Counter('response_structure_failures');
const endpointDuration = new Trend('endpoint_response_duration_ms', true);
const endpointTrendMaterializationThresholds = {};
for (const endpoint of ['conflicts', 'free_slots']) {
  for (const metricPhase of ['warmup', 'measurement']) {
    endpointTrendMaterializationThresholds[
      `endpoint_response_duration_ms{endpoint:${endpoint},phase:${metricPhase}}`
    ] = ['p(95)<60000'];
  }
}

const arrivalScenario = (endpoint) => ({
  executor: 'constant-arrival-rate',
  startTime: `${arrivalStartOffsetMs}ms`,
  rate: perScenarioRate,
  timeUnit,
  duration,
  preAllocatedVUs: Number(__ENV.PREALLOCATED_VUS || 256),
  maxVUs: Number(__ENV.MAX_VUS || 1024),
  gracefulStop: `${Number(__ENV.GRACEFUL_STOP_SECONDS || 5)}s`,
  tags: { endpoint, phase },
});

export const options = {
  discardResponseBodies: false,
  scenarios: {
    conflicts: arrivalScenario('conflicts'),
    free_slots: arrivalScenario('free_slots'),
  },
  thresholds: endpointTrendMaterializationThresholds,
  summaryTrendStats: ['avg', 'min', 'med', 'max', 'p(95)', 'p(99)'],
};

function isIsoDate(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function isConflictResponse(value) {
  return Array.isArray(value) && value.length > 0 && value.every((item) => {
    if (!item || typeof item !== 'object' || !item.first || !item.second) {
      return false;
    }
    const sidesAreValid = [item.first, item.second].every((side) =>
      Number.isInteger(side.ownerId)
      && side.ownerId > 0
      && typeof side.shared === 'boolean'
      && typeof side.detailsAvailable === 'boolean');
    const start = Date.parse(item.overlapStart);
    const end = Date.parse(item.overlapEnd);
    return sidesAreValid && Number.isFinite(start) && Number.isFinite(end) && start < end;
  });
}

function isFreeSlotResponse(value) {
  return Array.isArray(value) && value.length > 0 && value.every((slot) => {
    if (!slot || !isIsoDate(slot.start) || !isIsoDate(slot.end)) {
      return false;
    }
    return Date.parse(slot.start) < Date.parse(slot.end);
  });
}

function request(endpoint) {
  const index = exec.scenario.iterationInTest % workload.workload.length;
  const item = workload.workload[index];
  const token = item.token;
  const from = encodeURIComponent(workload.window.from);
  const to = encodeURIComponent(workload.window.to);
  const path = endpoint === 'conflicts'
    ? `/api/calendar/conflicts?lobbyId=${item.lobbyId}&start=${from}&end=${to}`
    : `/api/lobbies/${item.lobbyId}/free-slots?from=${from}&to=${to}`;
  const tags = { endpoint, phase };
  attempts.add(1, tags);

  const response = http.get(`${__ENV.BASE_URL}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
    tags: {
      ...tags,
      name: endpoint === 'conflicts'
        ? 'GET /api/calendar/conflicts'
        : 'GET /api/lobbies/{id}/free-slots',
    },
    timeout: `${timeoutMs}ms`,
  });

  endpointDuration.add(response.timings.duration, tags);
  let body;
  try {
    body = response.json();
  } catch {
    body = null;
  }
  const structureOk = endpoint === 'conflicts'
    ? isConflictResponse(body)
    : isFreeSlotResponse(body);
  const statusOk = response.status === 200;
  if (response.status === 401 || response.status === 403 || response.status === 404) {
    authFixtureFailures.add(1, tags);
  }
  if (!structureOk) {
    responseStructureFailures.add(1, tags);
  }
  if (statusOk && structureOk) {
    successes.add(1, tags);
  } else {
    failures.add(1, tags);
  }
  check(response, {
    'expected HTTP 200': () => statusOk,
    'expected response structure': () => structureOk,
  }, tags);
}

export default function () {
  request(exec.scenario.name === 'conflicts' ? 'conflicts' : 'free_slots');
}

export function handleSummary(data) {
  const destination = __ENV.SUMMARY_PATH;
  if (!destination) {
    throw new Error('SUMMARY_PATH is required');
  }
  return { [destination]: JSON.stringify(data, null, 2) };
}
