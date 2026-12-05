import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { evaluateTask04Metrics } from './fitness-evaluator.mjs';
import { buildFitnessOutputs, writeFitnessOutputs } from './fitness-output.mjs';
import { readTask04MetricsFile } from '../fitness.mjs';
import { PROTOCOL } from './task03-config.mjs';

const HASH = 'a'.repeat(64);
const FIELDS = ['x1_ms', 'x2_ms', 'x3_cpu_ms_per_success', 'x4_error_pct'];

function summarized(values) {
  const sorted = [...values].sort((left, right) => left - right);
  return {
    expected_run_count: 5,
    available_run_count: 5,
    median: sorted[2],
    minimum: sorted[0],
    maximum: sorted[4],
    range: sorted[4] - sorted[0],
    status: 'complete',
  };
}


function runDiagnostics() {
  return {
    validation_errors: [],
    timeout_count: 0,
    auth_or_fixture_failures: 0,
    matches_frozen_calibration: true,
    configuration_provenance: { matches_current_task03_protocol: true },
    request_sequence_provenance: {
      status: 'verified',
      recomputed_sha256: 'b'.repeat(64),
    },
    arrival_rate_plan: { aggregate_rps: 10 },
    workload_validation: {
      target_rps: 10,
      scheduled_seconds: 300,
      approved_scheduled_seconds: 300,
      expected_attempts_per_endpoint: 1500,
      actual_attempts_per_endpoint: { conflicts: 1500, free_slots: 1500 },
      observed_request_distribution: { conflicts_pct: 50, free_slots_pct: 50 },
      dropped_iterations: 0,
      observed_arrival_rate_rps: 10,
    },
  };
}

function measurements(fields) {
  const attempted = 3000;
  const failed = Math.round(fields.x4_error_pct * 30);
  const successful = attempted - failed;
  const cpuMs = fields.x3_cpu_ms_per_success * successful;
  return {
    attempted_requests: attempted,
    successful_requests: successful,
    failed_requests: failed,
    dropped_iterations: 0,
    backend_cpu_delta_s: cpuMs * 0.4 / 1000,
    db_cpu_delta_s: cpuMs * 0.6 / 1000,
    per_endpoint: {
      conflicts: { p95_ms: fields.x1_ms },
      free_slots: { p95_ms: fields.x2_ms },
    },
  };
}

function makeDocument({
  approved = true,
  includePilot = true,
  includeMain = true,
  valuesByState = null,
  configByState = {},
} = {}) {
  const fixture = PROTOCOL.fixture_reference.checksum;
  const stateValues = valuesByState ?? {
    S0: { x1_ms: 200, x2_ms: 300, x3_cpu_ms_per_success: 80, x4_error_pct: 0.2 },
    S1: { x1_ms: 220, x2_ms: 290, x3_cpu_ms_per_success: 90, x4_error_pct: 0.3 },
    S2: { x1_ms: 210, x2_ms: 310, x3_cpu_ms_per_success: 85, x4_error_pct: 0.4 },
    S3: { x1_ms: 190, x2_ms: 280, x3_cpu_ms_per_success: 75, x4_error_pct: 0.2 },
  };
  const runTable = [];
  const pilotIds = [];
  const mainIds = {};
  const commonIdentity = {
    target_rps: 10,
    config_hash: HASH,
    fixture_checksum: fixture,
    request_sequence_sha256: 'b'.repeat(64),
    scheduled_arrival_seconds: 300,
  };

  if (includePilot) {
    for (let index = 0; index < 5; index += 1) {
      const runId = 'pilot-run-' + index;
      const slot = 'pilot-S0-' + String(index + 1).padStart(2, '0');
      pilotIds.push(runId);
      runTable.push({
        run_id: runId,
        phase: 'pilot',
        state: 'S0',
        state_commit_sha: PROTOCOL.architecture_states.S0.commit,
        run_slot: slot,
        attempt: 1,
        validity: 'valid',
        pilot_sample_eligible: true,
        main_sample_eligible: false,
        image_id: 'sha256:image-S0',
        image_reference: PROTOCOL.architecture_states.S0.image,
        fixture_checksum: fixture,
        config_hash: HASH,
        target_rps: 10,
        measurement_start_utc: '2026-12-01T00:00:00.000Z',
        measurement_end_utc: '2026-12-01T00:05:00.000Z',
        x1_ms: 100 + index,
        x2_ms: 200 + index * 2,
        x3_cpu_ms_per_success: 50 + index * 3,
        x4_error_pct: 0.1 + index / 30,
        x5_complexity: 9,
        ...measurements({
          x1_ms: 100 + index,
          x2_ms: 200 + index * 2,
          x3_cpu_ms_per_success: 50 + index * 3,
          x4_error_pct: 0.1 + index / 30,
        }),
        diagnostics: runDiagnostics(),
      });
    }
  }

  const pilotStatus = {
    expected_s0_run_count: 5,
    record_count: includePilot ? 5 : 0,
    observed_run_count: includePilot ? 5 : 0,
    valid_comparable_run_count: includePilot ? 5 : 0,
    run_ids: pilotIds,
    attempt_run_ids: pilotIds,
    invalid_run_ids: [],
    missing_planned_slots: includePilot ? [] : Array.from({ length: 5 }, (_, index) =>
      'pilot-S0-' + String(index + 1).padStart(2, '0')),
    unqualified_planned_slots: [],
    ambiguous_duplicate_valid_attempts: [],
    preserved_adverse_attempts: [],
    unexpected_run_slots: [],
    slot_details: Array.from({ length: 5 }, (_, index) => {
      const slot = 'pilot-S0-' + String(index + 1).padStart(2, '0');
      const runId = includePilot ? pilotIds[index] : null;
      return {
        run_slot: slot,
        status: runId ? 'complete' : 'missing',
        selected_run_id: runId,
        selected_attempt: runId ? 1 : null,
        attempts: runId ? [{ run_id: runId, attempt: 1, validity: 'valid', sample_eligible: true }] : [],
      };
    }),
    status: includePilot ? 'complete' : approved ? 'not_started' : 'not_started_calibration_not_approved',
  };

  const mainStateSummaries = [];
  for (const state of PROTOCOL.run_protocol.main_state_order) {
    const ids = [];
    const perField = Object.fromEntries(FIELDS.map((field) => [field, []]));
    const staticX5 = state === 'S1' ? 11 : state === 'S2' ? 10 : state === 'S3' ? 9 : 9;
    if (includeMain) {
      for (let index = 0; index < 5; index += 1) {
        const runId = 'main-' + state + '-run-' + index;
        const slot = 'main-' + state + '-' + String(index + 1).padStart(2, '0');
        ids.push(runId);
        const data = {};
        for (const field of FIELDS) {
          const base = stateValues[state][field];
          const value = field === 'x4_error_pct'
            ? base + (index - 2) / 30
            : base + (index - 2) * 2;
          data[field] = value;
          perField[field].push(value);
        }
        runTable.push({
          run_id: runId,
          phase: 'main',
          state,
          state_commit_sha: PROTOCOL.architecture_states[state].commit,
          run_slot: slot,
          attempt: 1,
          validity: 'valid',
          pilot_sample_eligible: false,
          main_sample_eligible: true,
          image_id: 'sha256:image-' + state,
          image_reference: PROTOCOL.architecture_states[state].image,
          fixture_checksum: fixture,
          config_hash: configByState[state] ?? HASH,
          target_rps: 10,
          measurement_start_utc: '2026-12-02T00:00:00.000Z',
          measurement_end_utc: '2026-12-02T00:05:00.000Z',
          ...data,
          ...measurements(data),
          x5_complexity: staticX5,
          diagnostics: runDiagnostics(),
        });
      }
    }
    mainIds[state] = ids;
    mainStateSummaries.push({
      state,
      expected_main_run_count: 5,
      observed_main_run_count: includeMain ? 5 : 0,
      valid_comparable_main_run_count: includeMain ? 5 : 0,
      status: includeMain ? 'complete' : 'not_started',
      main_run_ids: ids,
      attempt_run_ids: ids,
      missing_planned_slots: includeMain ? [] : Array.from({ length: 5 }, (_, index) =>
        'main-' + state + '-' + String(index + 1).padStart(2, '0')),
      unqualified_planned_slots: [],
      ambiguous_duplicate_valid_attempts: [],
      preserved_adverse_attempts: [],
      unexpected_run_slots: [],
      slot_details: Array.from({ length: 5 }, (_, index) => {
        const slot = 'main-' + state + '-' + String(index + 1).padStart(2, '0');
        const runId = includeMain ? ids[index] : null;
        return {
          run_slot: slot,
          status: runId ? 'complete' : 'missing',
          selected_run_id: runId,
          selected_attempt: runId ? 1 : null,
          attempts: runId ? [{ run_id: runId, attempt: 1, validity: 'valid', sample_eligible: true }] : [],
        };
      }),
      common_protocol_identity: includeMain ? {
        ...commonIdentity,
        config_hash: configByState[state] ?? HASH,
      } : null,
      dynamic_metrics: Object.fromEntries(FIELDS.map((field) => [field, includeMain
        ? { unit: field === 'x4_error_pct' ? '%' : 'ms', ...summarized(perField[field]) }
        : {
          unit: field === 'x4_error_pct' ? '%' : 'ms',
          expected_run_count: 5,
          available_run_count: 0,
          median: null,
          minimum: null,
          maximum: null,
          range: null,
          status: 'not_started',
        }])),
      x5_complexity: {
        unit: 'count',
        value: staticX5,
        source_commit_sha: PROTOCOL.architecture_states[state].commit,
        status: 'deterministic_static_metric',
      },
    });
  }

  return {
    schema_version: 'task04-metrics-collection-v1',
    generated_at_utc: '2026-12-03T00:00:00.000Z',
    artifacts_directory: '/synthetic/task03/output',
    task03_input_is_read_only: true,
    fixture_reference_checksum: fixture,
    calibration_decisions: {
      formal_run_gate: {
        approved,
        selected_aggregate_rps: approved ? 10 : null,
        source: approved ? 'synthetic-approved-test-only' : null,
        frozen_config_path: approved ? '/synthetic/frozen-config.json' : null,
        source_result_path: approved ? '/synthetic/calibration-result.json' : null,
        source_result_sha256: approved ? 'e'.repeat(64) : null,
        validation_errors: approved ? [] : ['frozen_calibration_config_missing'],
      },
      original: { available: true, decision: 'no_candidate_passed', selected_aggregate_rps: null },
      amendments: [],
      formal_pilot_or_main_runs_started_by_collector: false,
    },
    pilot_status: pilotStatus,
    main_state_summaries: mainStateSummaries,
    run_table: runTable,
    static_metrics: {
      checkstyle_version: '10.20.0',
      method_scope: [
        'src/main/java/io/backend/lined/event/service/EventConflictAnalyzer.java',
        'src/main/java/io/backend/lined/event/service/EventServiceImpl.java',
      ],
      states: PROTOCOL.run_protocol.main_state_order.map((state) => {
        const complexity = state === 'S1' ? 11 : state === 'S2' ? 10 : state === 'S3' ? 9 : 9;
        const commit = PROTOCOL.architecture_states[state].commit;
        const sourceProvenance = [
          { path: 'src/main/java/io/backend/lined/event/service/EventConflictAnalyzer.java', commit_sha: commit, sha256: 'c'.repeat(64) },
          { path: 'src/main/java/io/backend/lined/event/service/EventServiceImpl.java', commit_sha: commit, sha256: 'd'.repeat(64) },
        ];
        return {
          state,
          state_commit_sha: commit,
          x5_complexity: complexity,
          method_count: 2,
          methods: [
            { source_file: sourceProvenance[0].path, source_commit_sha: commit, source_sha256: sourceProvenance[0].sha256, complexity: complexity - 1 },
            { source_file: sourceProvenance[1].path, source_commit_sha: commit, source_sha256: sourceProvenance[1].sha256, complexity },
          ],
          source_provenance: sourceProvenance,
        };
      }),
    },
  };
}

test('complete synthetic fixture evaluates five slots and reconciles all summaries', () => {
  const result = evaluateTask04Metrics(makeDocument(), { inputSha256: HASH });
  assert.equal(result.status, 'complete');
  assert.equal(result.configuration.approved_aggregate_rps, 10);
  assert.deepEqual(result.configuration.roc_weight_fractions, {
    x1: '62/300', x2: '62/300', x3: '27/300', x4: '137/300', x5: '12/300',
  });
  assert.equal(result.provenance.selected_pilot_run_ids.length, 5);
  assert.ok(result.states.every((state) => state.selected_main_run_ids.length === 5));
  assert.ok(result.states.every((state) => state.metrics.every((metric) => metric.range >= 0)));
  assert.equal(result.transitions[0].status, 'not_applicable_no_previous_state');
  assert.equal(result.transitions[0].delta_fitness_roc, null);
  assert.deepEqual(result.transitions.slice(1).map((transition) => [transition.from_state, transition.to_state]), [
    ['S0', 'S1'], ['S1', 'S2'], ['S2', 'S3'],
  ]);
});

test('reported summary mismatches are rejected while other known violations remain visible', () => {
  const document = makeDocument();
  document.main_state_summaries[0].dynamic_metrics.x1_ms.median += 50;
  for (const row of document.run_table.filter((item) => item.phase === 'main' && item.state === 'S0')) {
    row.x4_error_pct = 2;
    Object.assign(row, measurements({
      x1_ms: row.x1_ms,
      x2_ms: row.x2_ms,
      x3_cpu_ms_per_success: row.x3_cpu_ms_per_success,
      x4_error_pct: 2,
    }));
  }
  document.main_state_summaries[0].dynamic_metrics.x4_error_pct.median = 2;
  document.main_state_summaries[0].dynamic_metrics.x4_error_pct.minimum = 2;
  document.main_state_summaries[0].dynamic_metrics.x4_error_pct.maximum = 2;
  document.main_state_summaries[0].dynamic_metrics.x4_error_pct.range = 0;
  const result = evaluateTask04Metrics(document);
  const s0 = result.states[0];
  assert.equal(s0.metrics.find((metric) => metric.id === 'x1').value, null);
  assert.equal(s0.state_admissibility.classification, 'Inadmissible');
  assert.equal(s0.state_admissibility.complete, false);
  assert.equal(s0.generalized_fitness_roc, null);
  assert.ok(s0.state_admissibility.known_violations.includes('x4'));
  assert.ok(result.validity.validation_reasons.includes('S0_x1_ms_reported_summary_does_not_reconcile'));
});

test('partial transitions retain known P and N members without claiming a class', () => {
  const document = makeDocument();
  document.main_state_summaries[1].dynamic_metrics.x1_ms.median += 50;
  const result = evaluateTask04Metrics(document);
  const transition = result.transitions[1];
  assert.equal(transition.status, 'incomplete_evidence');
  assert.equal(transition.classification, null);
  assert.ok(transition.positive_change_metrics.includes('x2'));
  assert.ok(transition.negative_change_metrics.includes('x5'));
  assert.equal(transition.delta_deviations.x1, null);
});

test('missing or ambiguous planned run slots make the evidence incomplete', () => {
  const missing = makeDocument();
  const missingSummary = missing.main_state_summaries[0];
  const removedId = missingSummary.main_run_ids.pop();
  missingSummary.attempt_run_ids.pop();
  missingSummary.observed_main_run_count = 4;
  missingSummary.valid_comparable_main_run_count = 0;
  missingSummary.status = 'incomplete';
  missingSummary.missing_planned_slots = ['main-S0-05'];
  missingSummary.slot_details[4].status = 'missing';
  missingSummary.slot_details[4].selected_run_id = null;
  missing.run_table = missing.run_table.filter((row) => row.run_id !== removedId);
  const missingResult = evaluateTask04Metrics(missing);
  assert.equal(missingResult.states[0].status, 'incomplete');
  assert.ok(missingResult.validity.validation_reasons.includes('main_S0_selected_run_count_not_five'));

  const ambiguous = makeDocument();
  const original = ambiguous.run_table.find((row) => row.run_id === 'main-S0-run-0');
  ambiguous.run_table.push({ ...original, run_id: 'main-S0-duplicate-valid', attempt: 2 });
  const ambiguousResult = evaluateTask04Metrics(ambiguous);
  assert.ok(ambiguousResult.validity.validation_reasons.includes('main_S0_slot_has_multiple_valid_attempts:main-S0-01'));
});

test('a failed retry attempt remains visible and blocks a later valid attempt for its slot', () => {
  const document = makeDocument();
  const selected = document.run_table.find((row) => row.run_id === 'main-S0-run-0');
  const invalid = {
    ...selected,
    run_id: 'main-S0-run-0-failed-first',
    attempt: 1,
    validity: 'invalid',
    main_sample_eligible: false,
    failed_requests: 1,
    diagnostics: {
      ...runDiagnostics(),
      validation_errors: ['service_failure'],
      timeout_count: 0,
    },
  };
  selected.attempt = 2;
  document.run_table.push(invalid);
  const result = evaluateTask04Metrics(document);
  assert.ok(result.validity.validation_reasons.includes(
    'main_S0_slot_has_preserved_adverse_attempt:main-S0-01',
  ));
  assert.equal(result.states[0].status, 'incomplete');
});

test('static x5 is checked against the method-level results and source hashes', () => {
  const document = makeDocument();
  document.static_metrics.states[0].methods[0].complexity = 99;
  const result = evaluateTask04Metrics(document);
  assert.ok(result.validity.validation_reasons.includes(
    'static_metric_x5_does_not_match_method_results:S0',
  ));
  assert.equal(result.states[0].metrics.find((metric) => metric.id === 'x5').value, null);
  assert.equal(result.states[0].generalized_fitness_roc, null);
  assert.equal(result.states[0].status, 'incomplete');
  assert.ok(result.transitions.slice(1).every((transition) => transition.classification === null));

  const hashMismatch = makeDocument();
  hashMismatch.static_metrics.states[0].methods[0].source_sha256 = 'f'.repeat(64);
  const hashResult = evaluateTask04Metrics(hashMismatch);
  assert.ok(hashResult.validity.validation_reasons.includes(
    'static_metric_method_source_hash_mismatch:S0',
  ));
  assert.equal(hashResult.states[0].metrics.find((metric) => metric.id === 'x5').value, null);
});

test('incomparable states cannot produce transition classifications', () => {
  const result = evaluateTask04Metrics(makeDocument({ configByState: { S2: 'c'.repeat(64) } }));
  assert.equal(result.states[0].generalized_fitness_roc !== null, true);
  assert.ok(result.validity.validation_reasons.includes('main_states_have_incomparable_protocol_identities'));
  assert.ok(result.transitions.slice(1).every((transition) => transition.classification === null));
  assert.ok(result.transitions.slice(1).every((transition) => transition.status === 'incomplete_evidence'));
});

test('a missing intermediate state is never skipped to create a transition', () => {
  const document = makeDocument();
  const summary = document.main_state_summaries[1];
  const removedIds = [...summary.main_run_ids];
  summary.main_run_ids = [];
  summary.attempt_run_ids = [];
  summary.status = 'not_started';
  summary.valid_comparable_main_run_count = 0;
  summary.missing_planned_slots = summary.slot_details.map((slot) => slot.run_slot);
  summary.slot_details.forEach((slot) => {
    slot.status = 'missing';
    slot.selected_run_id = null;
  });
  document.run_table = document.run_table.filter((row) => !removedIds.includes(row.run_id));
  const result = evaluateTask04Metrics(document);
  assert.deepEqual(result.transitions.slice(1).map((transition) => [transition.from_state, transition.to_state]), [
    ['S0', 'S1'], ['S1', 'S2'], ['S2', 'S3'],
  ]);
  assert.ok(result.transitions.slice(1).every((transition) => transition.classification === null));
});

test('missing frozen calibration blocks x3 bounds and all complete fitness scores', () => {
  const result = evaluateTask04Metrics(makeDocument({ approved: false, includePilot: false, includeMain: false }));
  assert.equal(result.status, 'blocked');
  assert.equal(result.configuration.x3_bound, null);
  assert.equal(result.configuration.metrics.find((metric) => metric.id === 'x3').normalization, null);
  assert.ok(result.states.every((state) => state.generalized_fitness_roc === null));
  assert.equal(result.states[0].metrics.find((metric) => metric.id === 'x5').individual_pass, true);
  assert.equal(result.states[1].metrics.find((metric) => metric.id === 'x5').individual_pass, false);
  assert.ok(result.validity.validation_reasons.includes('formal_calibration_not_approved'));
});

test('incomplete pilot leaves epsilon and transition classes unavailable but keeps complete main F', () => {
  const document = makeDocument();
  document.pilot_status.run_ids.pop();
  document.pilot_status.status = 'incomplete';
  document.pilot_status.valid_comparable_run_count = 4;
  document.pilot_status.missing_planned_slots = ['pilot-S0-05'];
  document.pilot_status.slot_details[4].status = 'missing';
  document.pilot_status.slot_details[4].selected_run_id = null;
  document.run_table = document.run_table.filter((row) => row.run_id !== 'pilot-run-4');
  const result = evaluateTask04Metrics(document);
  assert.equal(result.configuration.pilot_change_thresholds.x1.value, null);
  assert.equal(result.states[0].generalized_fitness_roc !== null, true);
  assert.ok(result.transitions.slice(1).every((transition) => transition.classification === null));
});

test('equal-weight sensitivity uses the same main measurements and can reverse aggregate direction', () => {
  const b3 = 3400 / (0.99 * 10);
  const document = makeDocument({
    valuesByState: {
      S0: { x1_ms: 1000, x2_ms: 1000, x3_cpu_ms_per_success: 2 * b3, x4_error_pct: 0.1 },
      S1: { x1_ms: 4, x2_ms: 4, x3_cpu_ms_per_success: 4, x4_error_pct: 1.6 },
      S2: { x1_ms: 4, x2_ms: 4, x3_cpu_ms_per_success: 4, x4_error_pct: 1.6 },
      S3: { x1_ms: 4, x2_ms: 4, x3_cpu_ms_per_success: 4, x4_error_pct: 1.6 },
    },
  });
  const result = evaluateTask04Metrics(document);
  const transition = result.transitions[1];
  assert.equal(transition.aggregate_direction_roc, 'Deterioration');
  assert.equal(transition.aggregate_direction_equal_weights, 'Improvement');
  assert.equal(result.weight_sensitivity.states[1].aggregate_direction_differs, true);
  assert.equal(result.states[1].state_admissibility.classification, 'Inadmissible');
});

test('Task 04 file reading is read-only and outputs refuse existing files', (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'task05-test-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const inputDir = path.join(scratch, 'input');
  const outputDir = path.join(scratch, 'output');
  fs.mkdirSync(inputDir);
  const inputFile = path.join(inputDir, 'metrics-collection.json');
  const fixture = makeDocument({ approved: false, includePilot: false, includeMain: false });
  fs.writeFileSync(inputFile, JSON.stringify(fixture));
  const before = fs.readFileSync(inputFile);
  const loaded = readTask04MetricsFile(inputFile);
  const after = fs.readFileSync(inputFile);
  assert.deepEqual(after, before);
  assert.equal(loaded.sha256.length, 64);
  const result = evaluateTask04Metrics(loaded.document, {
    inputPath: loaded.absolutePath,
    inputSha256: loaded.sha256,
  });
  const outputs = buildFitnessOutputs(result);
  writeFitnessOutputs(outputs, outputDir, inputFile);
  assert.ok(fs.existsSync(path.join(outputDir, 'fitness-evaluation.json')));
  assert.throws(() => writeFitnessOutputs(outputs, outputDir, inputFile), /non-empty output directory/);
  assert.throws(() => writeFitnessOutputs(outputs, path.join(inputDir, 'nested'), inputFile),
    /separate new output directory/);
});
