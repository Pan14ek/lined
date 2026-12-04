import assert from 'node:assert/strict';
import test from 'node:test';

import {
  arrivalScheduleSustained,
  calibrationCandidatePasses,
  endpointArrivalCountSustained,
  nextAttemptPlan,
  scenarioArrivalPlan,
  scenarioStartOffsetMs,
  selectCalibrationRate,
} from './calibration.mjs';

const THRESHOLDS = {
  endpoint_p95_ms_max: 1000,
  failed_request_rate_pct_max: 1,
  mean_container_cpu_utilization_pct_max: 85,
  dropped_iterations_max: 0,
};

function candidate(targetRps, overrides = {}) {
  return {
    target_rps: targetRps,
    endpoint_p95_ms: { conflicts: 700, free_slots: 900 },
    failed_request_rate_pct: 0.5,
    container_cpu_utilization_pct: { backend: 60, postgres: 70 },
    dropped_iterations: 0,
    generator_schedule_sustained: true,
    ...overrides,
  };
}

test('calibration selects no rate when every candidate fails', () => {
  const candidates = [25, 50, 100, 200, 400].map((rate) => candidate(rate, {
    endpoint_p95_ms: { conflicts: 1100, free_slots: 1200 },
  }));

  assert.equal(selectCalibrationRate(candidates, THRESHOLDS), null);
});

test('calibration selects 400 RPS when all tested candidates pass', () => {
  const candidates = [25, 50, 100, 200, 400].map((rate) => candidate(rate));

  assert.equal(selectCalibrationRate(candidates, THRESHOLDS), 400);
});

test('calibration accepts exact approved threshold boundaries', () => {
  assert.equal(calibrationCandidatePasses(candidate(25, {
    endpoint_p95_ms: { conflicts: 1000, free_slots: 1000 },
    failed_request_rate_pct: 1,
    container_cpu_utilization_pct: { backend: 85, postgres: 85 },
    dropped_iterations: 0,
  }), THRESHOLDS), true);
});

test('calibration rejects a dropped iteration or unsustained arrival schedule', () => {
  assert.equal(calibrationCandidatePasses(candidate(25, {
    dropped_iterations: 1,
  }), THRESHOLDS), false);
  assert.equal(calibrationCandidatePasses(candidate(25, {
    generator_schedule_sustained: false,
  }), THRESHOLDS), false);
});

test('odd aggregate request rates retain an exact 50/50 mix over two seconds', () => {
  const plan = scenarioArrivalPlan(25);

  assert.deepEqual(plan, {
    rate_per_scenario: 25,
    time_unit: '2s',
    endpoint_rps: 12.5,
    aggregate_rps: 25,
  });
});

test('even aggregate request rates use one-second scenario rates', () => {
  assert.deepEqual(scenarioArrivalPlan(50), {
    rate_per_scenario: 25,
    time_unit: '1s',
    endpoint_rps: 25,
    aggregate_rps: 50,
  });
});

test('arrival schedule accepts exact balanced endpoint counts', () => {
  assert.equal(arrivalScheduleSustained([10, 10], 10, 0), true);
  assert.equal(endpointArrivalCountSustained(10, 10), true);
});

test('arrival schedule rejects imbalance, boundary extras, missing requests, and dropped work', () => {
  assert.equal(arrivalScheduleSustained([10, 11], 10, 0), false);
  assert.equal(arrivalScheduleSustained([11, 11], 10, 0), false);
  assert.equal(arrivalScheduleSustained([9, 9], 10, 0), false);
  assert.equal(arrivalScheduleSustained([10, 10], 10, 1), false);
  assert.equal(endpointArrivalCountSustained(11, 10), false);
});

test('resume reuses valid evidence only when the configuration hash matches', () => {
  const latest = {
    attempt: 3,
    config_hash: 'frozen-config-a',
    validity: 'valid',
  };

  assert.deepEqual(nextAttemptPlan(latest, 'frozen-config-a'), {
    attempt: 3,
    previous: latest,
    skip: true,
  });
  assert.deepEqual(nextAttemptPlan(latest, 'frozen-config-b'), {
    attempt: 4,
    previous: latest,
    repeatReason: 'configuration_changed: prior valid evidence used config frozen-config-a',
  });
});

test('resume retries invalid evidence even when the configuration hash matches', () => {
  const latest = {
    attempt: 2,
    config_hash: 'frozen-config-a',
    validity: 'invalid',
    failure_reason: 'generator schedule was not sustained',
  };

  assert.deepEqual(nextAttemptPlan(latest, 'frozen-config-a'), {
    attempt: 3,
    previous: latest,
    repeatReason: 'invalid: generator schedule was not sustained',
  });
});

test('scenario start offset centers offered arrivals within the phase window', () => {
  assert.equal(scenarioStartOffsetMs(1), 1000);
  assert.equal(scenarioStartOffsetMs(25), 40);
  assert.equal(scenarioStartOffsetMs(50), 20);
  assert.equal(scenarioStartOffsetMs(400), 3);
});
