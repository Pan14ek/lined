import test from 'node:test';
import assert from 'node:assert/strict';

import { aggregateEndpointPoint, createEndpointEvidence } from './k6-evidence.mjs';

function point(metric, endpoint, phase, value, time = '2026-12-04T12:00:00.000Z') {
  return {
    type: 'Point',
    metric,
    data: { value, time, tags: { endpoint, phase } },
  };
}

test('aggregates tagged endpoint counters and request boundaries independently', () => {
  const evidence = createEndpointEvidence();
  aggregateEndpointPoint(evidence, point('request_attempts', 'conflicts', 'measurement', 1), 'measurement');
  aggregateEndpointPoint(evidence, point('request_successes', 'conflicts', 'measurement', 1), 'measurement');
  aggregateEndpointPoint(evidence, point('request_attempts', 'free_slots', 'measurement', 1, '2026-12-04T12:00:02.000Z'), 'measurement');
  aggregateEndpointPoint(evidence, point('request_failures', 'free_slots', 'measurement', 1, '2026-12-04T12:00:02.000Z'), 'measurement');
  aggregateEndpointPoint(evidence, point('endpoint_response_duration_ms', 'conflicts', 'measurement', 180), 'measurement');

  assert.equal(evidence.endpoints.conflicts.request_attempts, 1);
  assert.equal(evidence.endpoints.conflicts.request_successes, 1);
  assert.equal(evidence.endpoints.free_slots.request_attempts, 1);
  assert.equal(evidence.endpoints.free_slots.request_failures, 1);
  assert.equal(evidence.endpoints.conflicts.response_duration_samples, 1);
  assert.equal(evidence.timeline.conflicts.count, 1);
  assert.equal(evidence.timeline.free_slots.last_utc, '2026-12-04T12:00:02.000Z');
});

test('ignores points from other phases and non-counter metrics', () => {
  const evidence = createEndpointEvidence();
  aggregateEndpointPoint(evidence, point('request_attempts', 'conflicts', 'warmup', 1), 'measurement');
  aggregateEndpointPoint(evidence, point('endpoint_response_duration_ms', 'conflicts', 'measurement', 100), 'measurement');

  assert.equal(evidence.endpoints.conflicts.request_attempts, 0);
  assert.equal(evidence.timeline.conflicts.count, 0);
});
