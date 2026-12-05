const ENDPOINTS = ['conflicts', 'free_slots'];
const COUNTERS = [
  'request_attempts',
  'request_successes',
  'request_failures',
  'auth_or_fixture_failures',
  'response_structure_failures',
];

export function createEndpointEvidence() {
  return {
    endpoints: Object.fromEntries(ENDPOINTS.map((endpoint) => [
      endpoint,
      {
        ...Object.fromEntries(COUNTERS.map((metric) => [metric, 0])),
        response_duration_samples: 0,
      },
    ])),
    timeline: Object.fromEntries(ENDPOINTS.map((endpoint) => [endpoint, {
      count: 0,
      first_utc: null,
      last_utc: null,
    }])),
  };
}

/** Adds one tagged k6 JSON point to the endpoint evidence aggregate. */
export function aggregateEndpointPoint(evidence, point, phase) {
  if (point.type !== 'Point') {
    return;
  }
  const tags = point.data?.tags;
  if (tags?.phase !== phase || !ENDPOINTS.includes(tags.endpoint)) {
    return;
  }
  const value = Number(point.data.value);
  if (!Number.isFinite(value)) {
    return;
  }
  if (point.metric === 'endpoint_response_duration_ms') {
    evidence.endpoints[tags.endpoint].response_duration_samples += 1;
    return;
  }
  if (!COUNTERS.includes(point.metric)) {
    return;
  }
  evidence.endpoints[tags.endpoint][point.metric] += value;
  if (point.metric !== 'request_attempts') {
    return;
  }

  const timestamp = new Date(point.data.time).toISOString();
  const timeline = evidence.timeline[tags.endpoint];
  timeline.count += value;
  if (!timeline.first_utc || timestamp < timeline.first_utc) {
    timeline.first_utc = timestamp;
  }
  if (!timeline.last_utc || timestamp > timeline.last_utc) {
    timeline.last_utc = timestamp;
  }
}
