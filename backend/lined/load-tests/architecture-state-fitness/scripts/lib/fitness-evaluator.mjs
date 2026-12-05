import { createExperimentModel, calculatePilotRanges, classifyAggregateDirection, classifyTransition, evaluateStateMetrics } from './fitness-model.mjs';
import { PROTOCOL } from './task03-config.mjs';

const STATES = PROTOCOL.run_protocol.main_state_order;
const EXPECTED_RUNS = 5;
const DYNAMIC_FIELDS = ['x1_ms', 'x2_ms', 'x3_cpu_ms_per_success', 'x4_error_pct'];
const DYNAMIC_IDS = ['x1', 'x2', 'x3', 'x4'];
const ALL_IDS = ['x1', 'x2', 'x3', 'x4', 'x5'];
const STATIC_SCOPE = [
  'src/main/java/io/backend/lined/event/service/EventConflictAnalyzer.java',
  'src/main/java/io/backend/lined/event/service/EventServiceImpl.java',
];

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stableJson(value) {
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  if (isRecord(value)) {
    return '{' + Object.keys(value).sort()
      .map((key) => JSON.stringify(key) + ':' + stableJson(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

function closeEnough(left, right) {
  return finiteNumber(left) && finiteNumber(right)
    && Math.abs(left - right) <= 1e-10 * Math.max(1, Math.abs(left), Math.abs(right));
}

function plannedSlots(phase, state) {
  if (phase === 'pilot') {
    if (state !== 'S0') return [];
    return Array.from({ length: EXPECTED_RUNS }, (_, index) =>
      'pilot-S0-' + String(index + 1).padStart(2, '0'));
  }
  return Array.from({ length: EXPECTED_RUNS }, (_, index) =>
    'main-' + state + '-' + String(index + 1).padStart(2, '0'));
}

function expectedFixtureChecksum() {
  return PROTOCOL.fixture_reference.checksum;
}

function addReason(reasons, reason) {
  if (!reasons.includes(reason)) reasons.push(reason);
}

function validMetricValue(field, value) {
  if (!finiteNumber(value) || value < 0) return false;
  if (field === 'x4_error_pct') return value <= 100;
  if (field === 'x5_complexity') return Number.isInteger(value);
  return true;
}

function collectRowsById(runTable, reasons) {
  const map = new Map();
  for (const row of runTable) {
    if (!isRecord(row) || typeof row.run_id !== 'string' || row.run_id.length === 0) {
      addReason(reasons, 'run_table_contains_row_without_run_id');
      continue;
    }
    const rows = map.get(row.run_id) ?? [];
    rows.push(row);
    map.set(row.run_id, rows);
  }
  return map;
}

function validateFormalRowContract(row, phase, state, rate, reasons) {
  const prefix = phase + '_' + state + '_run_contract_invalid:';
  const diagnostics = row.diagnostics ?? {};
  if (diagnostics.matches_frozen_calibration !== true) {
    addReason(reasons, prefix + row.run_id + ':frozen_calibration_not_matched');
  }
  if (diagnostics.configuration_provenance?.matches_current_task03_protocol !== true) {
    addReason(reasons, prefix + row.run_id + ':task03_configuration_not_reproduced');
  }
  const sequence = diagnostics.request_sequence_provenance;
  if (sequence?.status !== 'verified' || typeof sequence.recomputed_sha256 !== 'string'
    || !/^[a-f0-9]{64}$/i.test(sequence.recomputed_sha256)) {
    addReason(reasons, prefix + row.run_id + ':request_sequence_not_verified');
  }
  const workload = diagnostics.workload_validation;
  const expectedPerEndpoint = rate * PROTOCOL.run_protocol.measurement_seconds / 2;
  if (!isRecord(workload)
    || workload.target_rps !== rate
    || workload.scheduled_seconds !== PROTOCOL.run_protocol.measurement_seconds
    || workload.approved_scheduled_seconds !== PROTOCOL.run_protocol.measurement_seconds
    || workload.expected_attempts_per_endpoint !== expectedPerEndpoint
    || workload.actual_attempts_per_endpoint?.conflicts !== expectedPerEndpoint
    || workload.actual_attempts_per_endpoint?.free_slots !== expectedPerEndpoint
    || workload.observed_request_distribution?.conflicts_pct !== 50
    || workload.observed_request_distribution?.free_slots_pct !== 50
    || workload.dropped_iterations !== 0
    || !closeEnough(workload.observed_arrival_rate_rps, rate)
    || !closeEnough(diagnostics.arrival_rate_plan?.aggregate_rps, rate)
    || row.dropped_iterations !== 0) {
    addReason(reasons, prefix + row.run_id + ':workload_does_not_match_approved_schedule');
  }

  const conflictP95 = row.per_endpoint?.conflicts?.p95_ms;
  const freeSlotP95 = row.per_endpoint?.free_slots?.p95_ms;
  if (finiteNumber(row.x1_ms) && !closeEnough(row.x1_ms, conflictP95)) {
    addReason(reasons, prefix + row.run_id + ':x1_run_metric_does_not_reconcile');
  }
  if (finiteNumber(row.x2_ms) && !closeEnough(row.x2_ms, freeSlotP95)) {
    addReason(reasons, prefix + row.run_id + ':x2_run_metric_does_not_reconcile');
  }
  if (finiteNumber(row.x4_error_pct) && finiteNumber(row.attempted_requests)
    && row.attempted_requests > 0 && finiteNumber(row.failed_requests)
    && !closeEnough(row.x4_error_pct, 100 * row.failed_requests / row.attempted_requests)) {
    addReason(reasons, prefix + row.run_id + ':x4_run_metric_does_not_reconcile');
  }
  if (finiteNumber(row.x3_cpu_ms_per_success)) {
    if (!finiteNumber(row.successful_requests) || row.successful_requests <= 0
      || !finiteNumber(row.backend_cpu_delta_s) || !finiteNumber(row.db_cpu_delta_s)
      || !closeEnough(row.x3_cpu_ms_per_success,
        1000 * (row.backend_cpu_delta_s + row.db_cpu_delta_s) / row.successful_requests)) {
      addReason(reasons, prefix + row.run_id + ':x3_run_metric_does_not_reconcile');
    }
  } else if (row.successful_requests === 0 && row.x3_cpu_ms_per_success !== null) {
    addReason(reasons, prefix + row.run_id + ':x3_zero_denominator_not_null');
  }
}

function validateSelectedIds(ids, { phase, state, eligibilityField, rowsById, rate, reasons }) {
  if (!Array.isArray(ids)) {
    addReason(reasons, phase + '_' + state + '_selected_run_ids_missing');
    return [];
  }
  if (ids.length !== EXPECTED_RUNS) {
    addReason(reasons, phase + '_' + state + '_selected_run_count_not_five');
  }
  if (new Set(ids).size !== ids.length) {
    addReason(reasons, phase + '_' + state + '_selected_run_ids_ambiguous');
  }
  const expected = plannedSlots(phase, state);
  const selected = [];
  for (const id of ids) {
    if (typeof id !== 'string') {
      addReason(reasons, phase + '_' + state + '_selected_run_id_invalid');
      continue;
    }
    const matches = rowsById.get(id) ?? [];
    if (matches.length !== 1) {
      addReason(reasons, phase + '_' + state + '_selected_run_identity_missing_or_ambiguous:' + id);
      continue;
    }
    const row = matches[0];
    let rowValid = true;
    const slotAttempts = [...rowsById.values()].flat().filter((candidate) =>
      candidate?.phase === phase && candidate?.state === state && candidate?.run_slot === row.run_slot);
    const validSlotAttempts = slotAttempts.filter((candidate) => candidate.validity === 'valid');
    if (validSlotAttempts.length > 1) {
      addReason(reasons, phase + '_' + state + '_slot_has_multiple_valid_attempts:' + row.run_slot);
      rowValid = false;
    }
    const adverseAttempts = slotAttempts.filter((candidate) => candidate.validity !== 'valid'
      && ((finiteNumber(candidate.dropped_iterations) && candidate.dropped_iterations > 0)
        || (finiteNumber(candidate.diagnostics?.timeout_count) && candidate.diagnostics.timeout_count > 0)
        || (finiteNumber(candidate.failed_requests) && candidate.failed_requests > 0)));
    if (adverseAttempts.length > 0) {
      addReason(reasons, phase + '_' + state + '_slot_has_preserved_adverse_attempt:' + row.run_slot);
      rowValid = false;
    }
    if (row.phase !== phase || row.state !== state) {
      addReason(reasons, phase + '_' + state + '_selected_run_phase_or_state_mismatch:' + id);
      rowValid = false;
    }
    if (row.validity !== 'valid' || row[eligibilityField] !== true) {
      addReason(reasons, phase + '_' + state + '_selected_run_not_valid_and_eligible:' + id);
      rowValid = false;
    }
    if (!expected.includes(row.run_slot)) {
      addReason(reasons, phase + '_' + state + '_selected_run_slot_unplanned:' + id);
      rowValid = false;
    }
    if (!Number.isInteger(row.attempt) || row.attempt < 1) {
      addReason(reasons, phase + '_' + state + '_selected_run_attempt_invalid:' + id);
      rowValid = false;
    }
    if (row.state_commit_sha !== PROTOCOL.architecture_states[state]?.commit) {
      addReason(reasons, phase + '_' + state + '_state_commit_sha_mismatch:' + id);
      rowValid = false;
    }
    if (row.fixture_checksum !== expectedFixtureChecksum()) {
      addReason(reasons, phase + '_' + state + '_fixture_checksum_mismatch:' + id);
      rowValid = false;
    }
    if (rate === null || row.target_rps !== rate) {
      addReason(reasons, phase + '_' + state + '_approved_rate_mismatch:' + id);
      rowValid = false;
    }
    if (typeof row.config_hash !== 'string' || !/^[a-f0-9]{64}$/i.test(row.config_hash)) {
      addReason(reasons, phase + '_' + state + '_config_hash_missing_or_invalid:' + id);
      rowValid = false;
    }
    if (row.image_reference !== PROTOCOL.architecture_states[state]?.image) {
      addReason(reasons, phase + '_' + state + '_image_reference_mismatch:' + id);
      rowValid = false;
    }
    if (typeof row.image_id !== 'string' || row.image_id.length === 0) {
      addReason(reasons, phase + '_' + state + '_image_id_missing:' + id);
      rowValid = false;
    }
    if (!Array.isArray(row.diagnostics?.validation_errors)
      || row.diagnostics.validation_errors.length !== 0) {
      addReason(reasons, phase + '_' + state + '_run_validation_errors_present:' + id);
      rowValid = false;
    }
    const reasonCount = reasons.length;
    validateFormalRowContract(row, phase, state, rate, reasons);
    if (reasons.length > reasonCount) rowValid = false;
    if (rowValid) selected.push(row);
  }

  const selectedSlots = selected.map((row) => row.run_slot);
  if (new Set(selectedSlots).size !== selectedSlots.length) {
    addReason(reasons, phase + '_' + state + '_selected_slots_ambiguous');
    return [];
  }
  if (selectedSlots.length !== EXPECTED_RUNS
    || expected.some((slot) => !selectedSlots.includes(slot))) {
    addReason(reasons, phase + '_' + state + '_selected_planned_slots_incomplete');
  }
  return selected;
}

function validateSummaryIds(summary, ids, phase, state, reasons, selectedRows = []) {
  const summaryIds = phase === 'pilot' ? summary?.run_ids : summary?.main_run_ids;
  if (!Array.isArray(summaryIds) || !Array.isArray(ids)
    || stableJson(summaryIds) !== stableJson(ids)) {
    addReason(reasons, phase + '_' + state + '_summary_run_ids_mismatch');
  }
  const details = summary?.slot_details;
  const planned = plannedSlots(phase, state);
  if (!Array.isArray(details) || details.length !== EXPECTED_RUNS) {
    addReason(reasons, phase + '_' + state + '_slot_details_missing_or_incomplete');
    return;
  }
  const bySlot = new Map(details.map((item) => [item?.run_slot, item]));
  for (const slot of planned) {
    const detail = bySlot.get(slot);
    const selected = selectedRows.find((row) => row.run_slot === slot);
    if (!detail) {
      addReason(reasons, phase + '_' + state + '_slot_detail_missing:' + slot);
    } else if (selected) {
      if (detail.selected_run_id !== selected.run_id
        || detail.selected_attempt !== selected.attempt
        || !['complete', 'completed_after_retry'].includes(detail.status)) {
        addReason(reasons, phase + '_' + state + '_slot_detail_mismatch:' + slot);
      }
    } else if (detail.selected_run_id !== null
      || ['complete', 'completed_after_retry'].includes(detail.status)) {
      addReason(reasons, phase + '_' + state + '_slot_detail_unexpected_selection:' + slot);
    }
    if (Array.isArray(detail?.attempts)) {
      const validAttempts = detail.attempts.filter((item) => item?.validity === 'valid');
      if (validAttempts.length > 1) addReason(reasons, phase + '_' + state + '_slot_detail_ambiguous:' + slot);
      if (detail.attempts.some((item) => item?.validity !== 'valid'
        && item?.failure_classification === 'service_failure')) {
        addReason(reasons, phase + '_' + state + '_slot_detail_adverse_attempt:' + slot);
      }
    }
  }
}

function validSummaryMetric(metric, field, selectedRows, reasons, state) {
  const values = selectedRows.map((row) => row[field]);
  if (selectedRows.length !== EXPECTED_RUNS || values.some((value) => !validMetricValue(field, value))) {
    addReason(reasons, state + '_' + field + '_selected_measurements_incomplete_or_invalid');
    return { value: null, minimum: null, maximum: null, range: null, status: 'incomplete' };
  }
  const sorted = [...values].sort((left, right) => left - right);
  const median = sorted[2];
  const minimum = sorted[0];
  const maximum = sorted[4];
  const range = maximum - minimum;
  const reported = metric;
  if (!isRecord(reported)
    || reported.status !== 'complete'
    || reported.expected_run_count !== EXPECTED_RUNS
    || reported.available_run_count !== EXPECTED_RUNS
    || !closeEnough(reported.median, median)
    || !closeEnough(reported.minimum, minimum)
    || !closeEnough(reported.maximum, maximum)
    || !closeEnough(reported.range, range)) {
    addReason(reasons, state + '_' + field + '_reported_summary_does_not_reconcile');
    return { value: null, minimum: null, maximum: null, range: null, status: 'summary_mismatch' };
  }
  return { value: median, minimum, maximum, range, status: 'complete' };
}

function selectedIdentityIsComparable(rows, phase, state, reasons) {
  if (rows.length !== EXPECTED_RUNS) return false;
  const hashes = new Set(rows.map((row) => row.config_hash));
  const rates = new Set(rows.map((row) => row.target_rps));
  const fixtures = new Set(rows.map((row) => row.fixture_checksum));
  const imageIds = new Set(rows.map((row) => row.image_id));
  const sequenceHashes = new Set(rows.map((row) =>
    row.diagnostics?.request_sequence_provenance?.recomputed_sha256));
  if (hashes.size !== 1 || rates.size !== 1 || fixtures.size !== 1
    || imageIds.size !== 1 || sequenceHashes.size !== 1) {
    addReason(reasons, phase + '_' + state + '_selected_run_identities_not_comparable');
    return false;
  }
  return true;
}

function validateStaticMetrics(staticMetrics, reasons) {
  const byState = new Map();
  const validByState = new Map();
  const duplicateStates = new Set();
  let globallyValid = true;
  if (!isRecord(staticMetrics) || !Array.isArray(staticMetrics.states)) {
    addReason(reasons, 'static_metrics_states_missing');
    return { byState, validByState, globallyValid: false };
  }
  if (staticMetrics.checkstyle_version !== '10.20.0') {
    addReason(reasons, 'static_metrics_checkstyle_version_mismatch');
    globallyValid = false;
  }
  if (stableJson(staticMetrics.method_scope) !== stableJson(STATIC_SCOPE)) {
    addReason(reasons, 'static_metrics_method_scope_mismatch');
    globallyValid = false;
  }
  for (const item of staticMetrics.states) {
    if (!isRecord(item) || typeof item.state !== 'string') {
      addReason(reasons, 'static_metric_state_identity_invalid');
      globallyValid = false;
      continue;
    }
    if (!STATES.includes(item.state)) {
      addReason(reasons, 'static_metric_state_identity_invalid');
      globallyValid = false;
      continue;
    }
    if (byState.has(item.state)) {
      addReason(reasons, 'static_metric_state_duplicate:' + item.state);
      duplicateStates.add(item.state);
      continue;
    }
    byState.set(item.state, item);
  }
  for (const state of STATES) {
    const item = byState.get(state);
    if (!item) {
      addReason(reasons, 'static_metric_missing:' + state);
      validByState.set(state, false);
      continue;
    }
    let stateValid = !duplicateStates.has(state);
    if (item.state_commit_sha !== PROTOCOL.architecture_states[state].commit) {
      addReason(reasons, 'static_metric_commit_mismatch:' + state);
      stateValid = false;
    }
    if (!Number.isInteger(item.x5_complexity) || item.x5_complexity < 0) {
      addReason(reasons, 'static_metric_x5_missing_or_invalid:' + state);
      stateValid = false;
    }
    if (!Array.isArray(item.methods) || item.methods.length === 0
      || item.method_count !== item.methods.length
      || item.methods.some((method) => !isRecord(method)
        || !STATIC_SCOPE.includes(method.source_file)
        || method.source_commit_sha !== PROTOCOL.architecture_states[state].commit
        || typeof method.source_sha256 !== 'string'
        || !/^[a-f0-9]{64}$/i.test(method.source_sha256)
        || !Number.isInteger(method.complexity) || method.complexity < 0)) {
      addReason(reasons, 'static_metric_method_results_incomplete_or_invalid:' + state);
      stateValid = false;
    } else if (Math.max(...item.methods.map((method) => method.complexity)) !== item.x5_complexity) {
      addReason(reasons, 'static_metric_x5_does_not_match_method_results:' + state);
      stateValid = false;
    }
    if (!Array.isArray(item.source_provenance)
      || item.source_provenance.length !== STATIC_SCOPE.length
      || STATIC_SCOPE.some((scope) => !item.source_provenance.some((source) =>
        source?.path === scope
        && source.commit_sha === PROTOCOL.architecture_states[state].commit
        && typeof source.sha256 === 'string'
        && /^[a-f0-9]{64}$/i.test(source.sha256)))) {
      addReason(reasons, 'static_metric_source_provenance_incomplete_or_invalid:' + state);
      stateValid = false;
    } else if (item.methods?.some((method) => {
      const source = item.source_provenance.find((candidate) => candidate.path === method.source_file);
      return !source || source.sha256 !== method.source_sha256;
    })) {
      addReason(reasons, 'static_metric_method_source_hash_mismatch:' + state);
      stateValid = false;
    }
    validByState.set(state, stateValid);
  }
  return { byState, validByState, globallyValid };
}

function validateGate(document, reasons) {
  const gate = document?.calibration_decisions?.formal_run_gate;
  if (!isRecord(gate)) {
    addReason(reasons, 'formal_calibration_gate_missing');
    return null;
  }
  if (gate.approved !== true) {
    addReason(reasons, 'formal_calibration_not_approved');
    return null;
  }
  const rate = gate.selected_aggregate_rps;
  if (!Number.isInteger(rate) || rate < 1) {
    addReason(reasons, 'approved_aggregate_rate_missing_or_invalid');
    return null;
  }
  if (!Array.isArray(gate.validation_errors) || gate.validation_errors.length > 0) {
    addReason(reasons, 'formal_calibration_gate_validation_errors_missing_or_present');
    return null;
  }
  if (typeof gate.source !== 'string' || gate.source.length === 0
    || typeof gate.frozen_config_path !== 'string' || gate.frozen_config_path.length === 0
    || typeof gate.source_result_path !== 'string' || gate.source_result_path.length === 0
    || typeof gate.source_result_sha256 !== 'string'
    || !/^[a-f0-9]{64}$/i.test(gate.source_result_sha256)) {
    addReason(reasons, 'formal_calibration_provenance_missing_or_invalid');
    return null;
  }
  return rate;
}

function validatePilotAndMainOrder(pilotRows, allMainRows, reasons) {
  if (pilotRows.length !== EXPECTED_RUNS) return null;
  if (allMainRows.length === 0) return true;
  const pilotEnds = pilotRows.map((row) => Date.parse(row.measurement_end_utc));
  const mainStarts = allMainRows.map((row) => Date.parse(row.measurement_start_utc));
  if (pilotEnds.some((value) => !Number.isFinite(value))
    || mainStarts.some((value) => !Number.isFinite(value))) {
    addReason(reasons, 'pilot_main_measurement_order_unverifiable');
    return false;
  }
  if (Math.max(...pilotEnds) > Math.min(...mainStarts)) {
    addReason(reasons, 'pilot_thresholds_not_frozen_before_main_measurements');
    return false;
  }
  return true;
}

function metricResultWithSummary(spec, summary) {
  const result = summary ? { ...summary } : { value: null, minimum: null, maximum: null, range: null, status: 'missing' };
  return {
    id: spec.id,
    field: spec.field,
    unit: spec.unit,
    name: spec.name,
    value: result.value,
    minimum: result.minimum,
    maximum: result.maximum,
    range: result.range,
    bound_direction: spec.boundDirection,
    admissible_bound: spec.bound,
    optimization_direction: spec.optimizationDirection,
    normalization_interval: spec.normalization,
    weight_roc: spec.weight,
    weight_roc_fraction: spec.weightFraction,
    status: result.status,
  };
}

function metricValues(stateMetrics) {
  return Object.fromEntries(stateMetrics.map((metric) => [metric.id, metric.value]));
}

function enrichState(state, metrics, roc, equal) {
  const byId = Object.fromEntries(metrics.map((metric) => [metric.id, metric]));
  for (const evaluated of roc.metrics) {
    const metric = byId[evaluated.id];
    Object.assign(metric, {
      signed_deviation: evaluated.deviation,
      normalized_fitness: evaluated.normalizedFitness,
      individual_pass: evaluated.admissible,
      violation_magnitude: evaluated.deviation !== null && evaluated.deviation < 0
        ? -evaluated.deviation
        : 0,
    });
    if (evaluated.status !== 'complete') metric.evaluation_status = evaluated.status;
    const equalMetric = equal.metrics.find((item) => item.id === evaluated.id);
    metric.normalized_fitness_equal_weight_model = equalMetric?.normalizedFitness ?? null;
  }
  const values = metricValues(metrics);
  const allMetricsAvailable = metrics.every((metric) => finiteNumber(metric.value));
  return {
    state,
    selected_main_run_ids: [],
    selected_main_run_slots: [],
    status: allMetricsAvailable && roc.fitness_status === 'complete' ? 'complete' : 'incomplete',
    raw_metric_values: values,
    metrics,
    state_admissibility: roc.admissibility,
    generalized_fitness_roc: roc.fitness,
    generalized_fitness_roc_status: roc.fitness_status,
    generalized_fitness_equal_weights: equal.fitness,
    generalized_fitness_equal_weights_status: equal.fitness_status,
  };
}

function evaluateTransitions(states, model, epsilons, pilotThresholds, calibrationApproved, crossStateComparable) {
  const transitions = [{
    from_state: null,
    to_state: 'S0',
    status: 'not_applicable_no_previous_state',
    delta_deviations: null,
    delta_normalized_fitness: null,
    delta_fitness_roc: null,
    delta_fitness_equal_weights: null,
    positive_change_metrics: null,
    negative_change_metrics: null,
    classification: null,
    aggregate_direction_roc: null,
    aggregate_direction_equal_weights: null,
  }];
  for (let index = 1; index < STATES.length; index += 1) {
    const previous = states[index - 1];
    const current = states[index];
    const deltaDeviations = [];
    const deltaNormalized = {};
    for (const spec of model.metrics) {
      const prior = previous.metrics.find((item) => item.id === spec.id);
      const next = current.metrics.find((item) => item.id === spec.id);
      const deltaD = finiteNumber(prior?.signed_deviation) && finiteNumber(next?.signed_deviation)
        ? next.signed_deviation - prior.signed_deviation
        : null;
      deltaDeviations.push(deltaD);
      deltaNormalized[spec.id] = finiteNumber(prior?.normalized_fitness)
        && finiteNumber(next?.normalized_fitness)
        ? next.normalized_fitness - prior.normalized_fitness
        : null;
    }

    const epsilonValues = ALL_IDS.map((id) => epsilons[id]?.value);
    const transitionModel = classifyTransition(deltaDeviations, epsilonValues);
    const completePath = previous.status === 'complete'
      && current.status === 'complete'
      && transitionModel.status === 'complete'
      && ALL_IDS.every((id) => finiteNumber(deltaNormalized[id]));
    const deltaF = finiteNumber(previous.generalized_fitness_roc)
      && finiteNumber(current.generalized_fitness_roc)
      ? current.generalized_fitness_roc - previous.generalized_fitness_roc
      : null;
    const deltaEqual = finiteNumber(previous.generalized_fitness_equal_weights)
      && finiteNumber(current.generalized_fitness_equal_weights)
      ? current.generalized_fitness_equal_weights - previous.generalized_fitness_equal_weights
      : null;
    const mayClassify = completePath && pilotThresholds.status === 'complete'
      && calibrationApproved && crossStateComparable;
    const positive = transitionModel.positive.map((position) => ALL_IDS[position]);
    const negative = transitionModel.negative.map((position) => ALL_IDS[position]);
    transitions.push({
      from_state: previous.state,
      to_state: current.state,
      status: mayClassify ? 'complete' : 'incomplete_evidence',
      delta_deviations: Object.fromEntries(ALL_IDS.map((id, position) => [id, deltaDeviations[position]])),
      delta_normalized_fitness: deltaNormalized,
      delta_fitness_roc: deltaF,
      delta_fitness_equal_weights: deltaEqual,
      positive_change_metrics: positive,
      negative_change_metrics: negative,
      classification: mayClassify ? transitionModel.classification : null,
      aggregate_direction_roc: classifyAggregateDirection(deltaF),
      aggregate_direction_equal_weights: classifyAggregateDirection(deltaEqual),
    });
  }
  return transitions;
}

function observedPatterns(states, transitions) {
  const patterns = [];
  for (const transition of transitions.slice(1)) {
    if (transition.classification === 'Mixed Changes') {
      patterns.push({
        pattern: 'mixed_metric_changes',
        transition: transition.from_state + '->' + transition.to_state,
        positive_metrics: transition.positive_change_metrics,
        negative_metrics: transition.negative_change_metrics,
      });
    }
    const destination = states.find((item) => item.state === transition.to_state);
    if (destination?.state_admissibility.classification === 'Inadmissible'
      && transition.aggregate_direction_roc === 'Improvement') {
      patterns.push({
        pattern: 'aggregate_improvement_with_individual_constraint_violation',
        transition: transition.from_state + '->' + transition.to_state,
        violated_metrics: destination.state_admissibility.known_violations,
      });
    }
    if (transition.classification === 'Deterioration'
      && destination?.state_admissibility.classification === 'Admissible') {
      patterns.push({
        pattern: 'deterioration_while_state_remains_admissible',
        transition: transition.from_state + '->' + transition.to_state,
      });
    }
  }
  return patterns;
}

function buildApproachComparison(states, transitions, patterns) {
  const byState = states.map((state) => ({
    state: state.state,
    threshold_only: {
      individual_metric_results: Object.fromEntries(state.metrics.map((metric) => [
        metric.id,
        metric.individual_pass === null ? null : metric.individual_pass ? 'Pass' : 'Fail',
      ])),
      state_admissibility: state.state_admissibility.classification,
      admissibility_complete: state.state_admissibility.complete,
    },
    aggregate_only: {
      generalized_fitness_roc: state.generalized_fitness_roc,
      fitness_status: state.generalized_fitness_roc_status,
      delta_from_previous_state: null,
      direction_from_previous_state: null,
    },
    proposed_method: {
      raw_metric_values: state.raw_metric_values,
      signed_deviations: Object.fromEntries(state.metrics.map((metric) => [metric.id, metric.signed_deviation])),
      normalized_fitness: Object.fromEntries(state.metrics.map((metric) => [metric.id, metric.normalized_fitness])),
      violated_constraints: state.state_admissibility.known_violations,
      state_admissibility: state.state_admissibility.classification,
      state_admissibility_complete: state.state_admissibility.complete,
    },
  }));
  for (const transition of transitions.slice(1)) {
    const state = byState.find((item) => item.state === transition.to_state);
    if (!state) continue;
    state.aggregate_only.delta_from_previous_state = transition.delta_fitness_roc;
    state.aggregate_only.direction_from_previous_state = transition.aggregate_direction_roc;
    state.proposed_method.metric_changes = transition.delta_deviations;
    state.proposed_method.normalized_fitness_changes = transition.delta_normalized_fitness;
    state.proposed_method.positive_change_metrics = transition.positive_change_metrics;
    state.proposed_method.negative_change_metrics = transition.negative_change_metrics;
    state.proposed_method.transition_classification = transition.classification;
    state.proposed_method.delta_fitness = transition.delta_fitness_roc;
  }
  return {
    approaches: {
      threshold_only: ['Individual metric pass/fail', 'State admissibility'],
      aggregate_only: ['Generalized fitness F', 'Delta F', 'Direction by the sign of Delta F'],
      proposed_method: [
        'Raw metric values',
        'Individual signed deviations',
        'Normalized metric fitness',
        'Metric-by-metric changes',
        'Violated constraints and state admissibility',
        'P and N sets and transition classification',
        'Generalized fitness F and Delta F',
      ],
    },
    proposed_information_not_in_threshold_only: [
      'Magnitude and normalized fitness of each metric',
      'Changes in each metric between consecutive states',
      'Which constraints were violated and by how much',
      'P and N sets with a transition class independent of admissibility',
      'Generalized fitness change',
    ],
    proposed_information_not_in_aggregate_only: [
      'Individual metric values, deviations, and normalized fitness',
      'Individual constraint pass/fail and violation magnitude',
      'State admissibility independent of F',
      'P and N sets and transition class independent of F',
    ],
    state_comparison: byState,
    observed_patterns: patterns,
    empirical_claim: 'No empirical advantage is inferred; observed patterns are listed only when actual selected main measurements support them.',
  };
}

export function evaluateTask04Metrics(document, { inputPath = null, inputSha256 = null } = {}) {
  const reasons = [];
  if (!isRecord(document)) {
    addReason(reasons, 'task04_document_not_an_object');
    document = {};
  }
  if (document.schema_version !== 'task04-metrics-collection-v1') {
    addReason(reasons, 'task04_schema_version_unsupported_or_missing');
  }
  for (const key of ['run_table', 'main_state_summaries', 'static_metrics']) {
    if (key === 'static_metrics') {
      if (!isRecord(document[key])) addReason(reasons, 'task04_' + key + '_missing_or_invalid');
    } else if (!Array.isArray(document[key])) {
      addReason(reasons, 'task04_' + key + '_missing_or_invalid');
    }
  }
  const runTable = Array.isArray(document.run_table) ? document.run_table : [];
  const stateSummaries = Array.isArray(document.main_state_summaries) ? document.main_state_summaries : [];
  const stateSummaryById = new Map();
  for (const item of stateSummaries) {
    if (!isRecord(item) || typeof item.state !== 'string') {
      addReason(reasons, 'main_state_summary_identity_invalid');
      continue;
    }
    if (stateSummaryById.has(item.state)) addReason(reasons, 'main_state_summary_duplicate:' + item.state);
    else stateSummaryById.set(item.state, item);
  }
  const rowsById = collectRowsById(runTable, reasons);
  const rate = validateGate(document, reasons);
  const fixtureMatches = document.fixture_reference_checksum === expectedFixtureChecksum();
  if (!fixtureMatches) addReason(reasons, 'task04_fixture_reference_checksum_mismatch');
  const staticValidation = validateStaticMetrics(document.static_metrics, reasons);
  const staticByState = staticValidation.byState;
  const pilotStatus = isRecord(document.pilot_status) ? document.pilot_status : {};
  const pilotIds = pilotStatus.run_ids;
  if (pilotStatus.expected_s0_run_count !== EXPECTED_RUNS) addReason(reasons, 'pilot_expected_run_count_not_five');
  if (pilotStatus.status !== 'complete') addReason(reasons, 'pilot_evidence_not_complete');

  const validRate = rate !== null && fixtureMatches;
  const pilotRows = validateSelectedIds(pilotIds, {
    phase: 'pilot',
    state: 'S0',
    eligibilityField: 'pilot_sample_eligible',
    rowsById,
    rate: validRate ? rate : null,
    reasons,
  });
  validateSummaryIds(pilotStatus, pilotIds, 'pilot', 'S0', reasons, pilotRows);
  const pilotComparable = selectedIdentityIsComparable(pilotRows, 'pilot', 'S0', reasons);

  const mainSelections = {};
  const mainRowsByState = {};
  for (const state of STATES) {
    const summary = stateSummaryById.get(state);
    if (!summary) addReason(reasons, 'main_state_summary_missing:' + state);
    if (summary?.expected_main_run_count !== EXPECTED_RUNS
      || summary?.observed_main_run_count !== EXPECTED_RUNS) {
      addReason(reasons, 'main_state_expected_or_observed_run_count_not_five:' + state);
    }
    if (summary?.status !== 'complete') addReason(reasons, 'main_state_not_complete:' + state);
    if (summary?.valid_comparable_main_run_count !== EXPECTED_RUNS) {
      addReason(reasons, 'main_state_valid_comparable_run_count_not_five:' + state);
    }
    const ids = summary?.main_run_ids;
    const selected = validateSelectedIds(ids, {
      phase: 'main',
      state,
      eligibilityField: 'main_sample_eligible',
      rowsById,
      rate: validRate ? rate : null,
      reasons,
    });
    validateSummaryIds(summary, ids, 'main', state, reasons, selected);
    const comparable = selectedIdentityIsComparable(selected, 'main', state, reasons);
    if (summary?.common_protocol_identity === null || summary?.common_protocol_identity === undefined) {
      addReason(reasons, 'main_common_protocol_identity_missing:' + state);
    } else if (selected.length > 0) {
      const identity = summary.common_protocol_identity;
      for (const row of selected) {
        const seqHash = row.diagnostics?.request_sequence_provenance?.recomputed_sha256;
        const scheduled = row.diagnostics?.workload_validation?.scheduled_seconds;
        if (identity.target_rps !== row.target_rps
          || identity.config_hash !== row.config_hash
          || identity.fixture_checksum !== row.fixture_checksum
          || identity.request_sequence_sha256 !== seqHash
          || identity.scheduled_arrival_seconds !== scheduled) {
          addReason(reasons, 'main_common_protocol_identity_does_not_match_selected_rows:' + state);
          break;
        }
      }
    }
    mainSelections[state] = { ids: Array.isArray(ids) ? ids : [], rows: selected, summary, comparable };
    mainRowsByState[state] = selected;
  }

  const protocolIdentities = STATES.map((state) => stateSummaryById.get(state)?.common_protocol_identity)
    .filter((item) => item !== null && item !== undefined);
  const allSelectedMainRows = STATES.flatMap((state) => mainRowsByState[state] ?? []);
  const rowsShareProtocol = allSelectedMainRows.length === STATES.length * EXPECTED_RUNS
    && new Set(allSelectedMainRows.map((row) => stableJson({
      target_rps: row.target_rps,
      config_hash: row.config_hash,
      fixture_checksum: row.fixture_checksum,
    }))).size === 1;
  const noMainSelectionErrors = !reasons.some((reason) =>
    reason.startsWith('main_') || reason.startsWith('static_metric_')
    || reason.startsWith('run_table_') || reason.startsWith('task04_schema_'));
  const crossStateComparable = protocolIdentities.length === STATES.length
    && protocolIdentities.every((identity) => stableJson(identity) === stableJson(protocolIdentities[0]))
    && rowsShareProtocol && noMainSelectionErrors;
  if (!crossStateComparable) addReason(reasons, 'main_states_have_incomparable_protocol_identities');
  const selectedConfigHashes = [...pilotRows, ...allSelectedMainRows].map((row) => row.config_hash);
  if (selectedConfigHashes.length > 1 && new Set(selectedConfigHashes).size > 1) {
    addReason(reasons, 'pilot_and_main_configuration_hashes_differ');
  }
  const allMainRows = runTable.filter((row) => row?.phase === 'main');
  const pilotMainImageMatches = pilotRows.length === 0 || (mainRowsByState.S0 ?? []).length === 0
    || new Set([...pilotRows, ...mainRowsByState.S0].map((row) => row.image_id)).size === 1;
  if (!pilotMainImageMatches) addReason(reasons, 'pilot_and_main_S0_image_id_mismatch');
  const pilotProtocolHashes = [...pilotRows, ...allSelectedMainRows].map((row) => stableJson({
    target_rps: row.target_rps,
    config_hash: row.config_hash,
    fixture_checksum: row.fixture_checksum,
    request_sequence_sha256: row.diagnostics?.request_sequence_provenance?.recomputed_sha256,
  }));
  const pilotMainProtocolMatches = pilotProtocolHashes.length < 2
    || new Set(pilotProtocolHashes).size === 1;
  if (!pilotMainProtocolMatches) addReason(reasons, 'pilot_and_main_protocol_identities_differ');
  const pilotBeforeMain = validatePilotAndMainOrder(pilotRows, allMainRows, reasons);
  const pilotSelectionHasNoErrors = !reasons.some((reason) => reason.startsWith('pilot_'));
  const pilotIsComplete = pilotStatus.status === 'complete'
    && pilotStatus.expected_s0_run_count === EXPECTED_RUNS
    && pilotRows.length === EXPECTED_RUNS
    && pilotComparable
    && pilotBeforeMain
    && pilotMainImageMatches
    && pilotMainProtocolMatches
    && pilotSelectionHasNoErrors
    && pilotRows.every((row) => DYNAMIC_FIELDS.every((field) => validMetricValue(field, row[field])));
  if (pilotRows.length === EXPECTED_RUNS && !pilotRows.every((row) =>
    DYNAMIC_FIELDS.every((field) => validMetricValue(field, row[field])))) {
    addReason(reasons, 'pilot_dynamic_measurements_incomplete_or_invalid');
  }

  const pilotValues = {};
  for (const field of DYNAMIC_FIELDS) {
    const id = 'x' + (DYNAMIC_FIELDS.indexOf(field) + 1);
    pilotValues[id] = pilotIsComplete ? pilotRows.map((row) => row[field]) : [];
  }
  const pilotThresholds = calculatePilotRanges(pilotValues);
  if (!pilotIsComplete) {
    for (const id of DYNAMIC_IDS) {
      pilotThresholds[id].value = null;
      pilotThresholds[id].status = 'pilot_evidence_invalid_or_incomplete';
    }
  }
  pilotThresholds.status = pilotIsComplete ? 'complete' : 'incomplete';
  pilotThresholds.selected_run_ids = pilotIsComplete ? [...pilotIds] : [];
  pilotThresholds.provenance = {
    source: 'task04 run_table selected valid S0 pilot slots',
    selected_run_ids: pilotIsComplete ? [...pilotIds] : [],
    reported_selected_run_ids: Array.isArray(pilotIds) ? [...pilotIds] : [],
    attempt_run_ids: Array.isArray(pilotStatus.attempt_run_ids) ? [...pilotStatus.attempt_run_ids] : [],
    run_slots: pilotIsComplete ? pilotRows.map((row) => row.run_slot) : [],
    input_schema_version: document.schema_version ?? null,
    frozen_before_main: pilotBeforeMain,
    slot_details: pilotStatus.slot_details ?? [],
  };
  const epsilons = Object.fromEntries(ALL_IDS.map((id) => [id, pilotThresholds[id]]));

  const experimentModel = createExperimentModel(validRate ? rate : null);
  const states = STATES.map((state) => {
    const reasonsForState = [];
    const selection = mainSelections[state];
    const summary = selection?.summary;
    const selectedRows = selection?.rows ?? [];
    const stateMetricsSummary = {};
    for (let index = 0; index < DYNAMIC_FIELDS.length; index += 1) {
      const field = DYNAMIC_FIELDS[index];
      const id = DYNAMIC_IDS[index];
      stateMetricsSummary[id] = validSummaryMetric(
        summary?.dynamic_metrics?.[field],
        field,
        selectedRows,
        reasonsForState,
        state,
      );
      if (stateMetricsSummary[id].status !== 'complete') {
        // Metric evidence remains unavailable; no summary-only value is admitted.
      }
      if (!selection?.comparable) addReason(reasonsForState, 'selected_main_runs_not_comparable');
    }
    const staticItem = staticByState.get(state);
    const expectedCommit = PROTOCOL.architecture_states[state].commit;
    const staticEvidenceValid = staticValidation.globallyValid
      && staticValidation.validByState.get(state) === true;
    const x5Value = staticEvidenceValid
      && staticItem?.state_commit_sha === expectedCommit
      && Number.isInteger(staticItem?.x5_complexity)
      && staticItem.x5_complexity >= 0
      ? staticItem.x5_complexity
      : null;
    const reportedX5 = summary?.x5_complexity?.value;
    let x5Reconciled = true;
    if (x5Value !== null && reportedX5 !== null && reportedX5 !== undefined
      && !closeEnough(reportedX5, x5Value)) {
      addReason(reasonsForState, 'x5_reported_summary_does_not_reconcile');
      x5Reconciled = false;
    }
    for (const row of selectedRows) {
      if (finiteNumber(row.x5_complexity) && x5Value !== null
        && row.x5_complexity !== x5Value) {
        addReason(reasonsForState, 'x5_selected_run_does_not_match_static_evidence:' + row.run_id);
        x5Reconciled = false;
      }
    }
    const acceptedX5 = x5Reconciled ? x5Value : null;
    stateMetricsSummary.x5 = {
      value: acceptedX5,
      minimum: acceptedX5,
      maximum: acceptedX5,
      range: acceptedX5 === null ? null : 0,
      status: x5Value === null ? 'invalid_or_missing_static_evidence'
        : !x5Reconciled ? 'static_evidence_mismatch' : 'deterministic_static_metric',
    };
    const metrics = experimentModel.metrics.map((spec) =>
      metricResultWithSummary(spec, stateMetricsSummary[spec.id]));
    const valuesById = Object.fromEntries(metrics.map((metric) => [metric.id, metric.value]));
    const roc = evaluateStateMetrics(experimentModel.metrics, valuesById,
      experimentModel.metrics.map((metric) => metric.weight));
    const equal = evaluateStateMetrics(experimentModel.metrics, valuesById,
      experimentModel.metrics.map(() => 1 / experimentModel.metrics.length));
    const stateResult = enrichState(state, metrics, roc, equal);
    const stateMetricsComplete = DYNAMIC_IDS.every((id) => stateMetricsSummary[id].status === 'complete')
      && stateMetricsSummary.x5.status === 'deterministic_static_metric';
    stateResult.status = stateMetricsComplete && selectedRows.length === EXPECTED_RUNS
      && summary?.status === 'complete'
      && summary?.valid_comparable_main_run_count === EXPECTED_RUNS
      && selection?.comparable
      ? 'complete'
      : 'incomplete';
    stateResult.selected_main_run_ids = selectedRows.length === EXPECTED_RUNS ? selectedRows.map((row) => row.run_id) : [];
    stateResult.selected_main_run_slots = selectedRows.length === EXPECTED_RUNS ? selectedRows.map((row) => row.run_slot) : [];
    stateResult.evidence_reasons = reasonsForState;
    stateResult.sample = {
      expected_valid_slots: plannedSlots('main', state),
      selected_run_ids: stateResult.selected_main_run_ids,
      selected_run_slots: stateResult.selected_main_run_slots,
      task04_status: summary?.status ?? 'missing',
      task04_missing_planned_slots: summary?.missing_planned_slots ?? plannedSlots('main', state),
      task04_unqualified_planned_slots: summary?.unqualified_planned_slots ?? [],
      task04_ambiguous_duplicate_valid_attempts: summary?.ambiguous_duplicate_valid_attempts ?? [],
      attempt_run_ids: summary?.attempt_run_ids ?? [],
      summary_reconciled: DYNAMIC_IDS.every((id) => stateMetricsSummary[id].status === 'complete')
        && stateMetricsSummary.x5.status === 'deterministic_static_metric',
    };
    return stateResult;
  });

  const modelMetricsById = Object.fromEntries(experimentModel.metrics.map((metric) => [metric.id, metric]));
  for (const state of states) {
    for (const metric of state.metrics) {
      const spec = modelMetricsById[metric.id];
      if (spec && metric.admissible_bound === null && finiteNumber(metric.value)) {
        metric.bound_unavailable_reason = validRate ? 'metric_model_configuration_invalid' : 'approved_frozen_rate_unavailable';
      }
    }
  }

  const transitions = evaluateTransitions(states, experimentModel, epsilons, pilotThresholds,
    validRate && fixtureMatches, crossStateComparable);
  const patterns = observedPatterns(states, transitions);
  const approachComparison = buildApproachComparison(states, transitions, patterns);
  const sensitivity = states.map((state, index) => {
    const previous = index > 0 ? states[index - 1] : null;
    const rocDelta = previous && finiteNumber(state.generalized_fitness_roc)
      && finiteNumber(previous.generalized_fitness_roc)
      ? state.generalized_fitness_roc - previous.generalized_fitness_roc : null;
    const equalDelta = previous && finiteNumber(state.generalized_fitness_equal_weights)
      && finiteNumber(previous.generalized_fitness_equal_weights)
      ? state.generalized_fitness_equal_weights - previous.generalized_fitness_equal_weights : null;
    const rocDirection = classifyAggregateDirection(rocDelta);
    const equalDirection = classifyAggregateDirection(equalDelta);
    return {
      state: state.state,
      generalized_fitness_roc: state.generalized_fitness_roc,
      generalized_fitness_equal_weights: state.generalized_fitness_equal_weights,
      delta_fitness_roc: rocDelta,
      delta_fitness_equal_weights: equalDelta,
      aggregate_direction_roc: rocDirection,
      aggregate_direction_equal_weights: equalDirection,
      aggregate_direction_differs: rocDirection !== null && equalDirection !== null
        ? rocDirection !== equalDirection : null,
    };
  });

  const mainValidationFailed = reasons.some((reason) =>
    reason.startsWith('main_')
    || reason.startsWith('static_metric_')
    || reason.startsWith('run_table_')
    || reason.startsWith('task04_schema_'));
  const mainComplete = states.every((state) => state.status === 'complete')
    && crossStateComparable && !mainValidationFailed;
  const allValidationReasons = [...reasons];
  for (const state of states) {
    for (const reason of state.evidence_reasons) addReason(allValidationReasons, reason);
  }
  const overallStatus = !validRate ? 'blocked'
    : mainComplete && pilotThresholds.status === 'complete' && allValidationReasons.length === 0 ? 'complete'
      : 'incomplete';
  return {
    schema_version: 'task05-fitness-evaluation-v1',
    status: overallStatus,
    validity: {
      task04_schema: document.schema_version === 'task04-metrics-collection-v1' ? 'valid' : 'invalid',
      formal_calibration: validRate ? 'approved' : 'blocked',
      fixture_identity: fixtureMatches ? 'valid' : 'invalid',
      pilot_evidence: pilotThresholds.status,
      main_evidence: mainComplete ? 'complete' : 'incomplete',
      validation_reasons: allValidationReasons,
    },
    provenance: {
      input_path: inputPath,
      input_sha256: inputSha256,
      task04_schema_version: document.schema_version ?? null,
      task04_generated_at_utc: document.generated_at_utc ?? null,
      task04_artifacts_directory: document.artifacts_directory ?? null,
      calibration_decisions: {
        formal_run_gate: document.calibration_decisions?.formal_run_gate ?? null,
        original: document.calibration_decisions?.original ?? null,
        amendments: document.calibration_decisions?.amendments ?? [],
      },
      task04_input_is_read_only: true,
      fixture_reference_checksum: document.fixture_reference_checksum ?? null,
      expected_fixture_reference_checksum: expectedFixtureChecksum(),
      selected_pilot_run_ids: pilotThresholds.selected_run_ids,
      reported_pilot_run_ids: Array.isArray(pilotIds) ? [...pilotIds] : [],
      pilot_attempt_run_ids: Array.isArray(pilotStatus.attempt_run_ids) ? [...pilotStatus.attempt_run_ids] : [],
      selected_main_run_ids_by_state: Object.fromEntries(states.map((state) =>
        [state.state, state.selected_main_run_ids])),
      reported_main_run_ids_by_state: Object.fromEntries(STATES.map((state) =>
        [state, Array.isArray(mainSelections[state]?.ids) ? [...mainSelections[state].ids] : []])),
      selected_main_run_provenance_by_state: Object.fromEntries(STATES.map((state) => [
        state,
        (mainSelections[state]?.rows ?? []).map((row) => ({
          run_id: row.run_id,
          run_slot: row.run_slot,
          attempt: row.attempt,
          repeat_reason: row.repeat_reason ?? null,
          retry_reason: row.retry_reason ?? null,
          state_commit_sha: row.state_commit_sha,
          image_id: row.image_id,
          fixture_checksum: row.fixture_checksum,
          config_hash: row.config_hash,
          target_rps: row.target_rps,
          measurement_start_utc: row.measurement_start_utc,
          measurement_end_utc: row.measurement_end_utc,
        })),
      ])),
      static_metric_provenance_by_state: Object.fromEntries(STATES.map((state) => {
        const item = staticByState.get(state);
        return [state, item ? {
          state_commit_sha: item.state_commit_sha ?? null,
          x5_complexity: item.x5_complexity ?? null,
          source_provenance: item.source_provenance ?? [],
          checkstyle_version: document.static_metrics?.checkstyle_version ?? null,
          counting_options: document.static_metrics?.counting_options ?? null,
        } : null];
      })),
      invalid_or_unselected_run_count: (() => {
        const selectedIds = new Set([
          ...pilotThresholds.selected_run_ids,
          ...states.flatMap((state) => state.selected_main_run_ids),
        ]);
        return runTable.filter((row) => row?.phase === 'pilot' || row?.phase === 'main')
          .filter((row) => row?.validity !== 'valid' || !selectedIds.has(row?.run_id)).length;
      })(),
    },
    configuration: {
      ...experimentModel,
      metrics: experimentModel.metrics.map((metric) => ({
        ...metric,
        bound_status: finiteNumber(metric.bound) ? 'configured' : 'unavailable_approved_rate_missing',
      })),
      pilot_change_thresholds: pilotThresholds,
      external_weights_supported: true,
      direction_and_bound_direction_supported_independently: true,
      frozen_before_main: pilotBeforeMain,
    },
    states,
    transitions,
    approach_comparison: approachComparison,
    weight_sensitivity: {
      comparison: 'Same observations, bounds, normalization intervals, and pilot-derived epsilon; ROC versus equal weights (1/5).',
      states: sensitivity,
      differing_aggregate_directions: sensitivity.filter((item) => item.aggregate_direction_differs === true)
        .map((item) => item.state),
    },
    actual_main_patterns: patterns,
    empirical_results_status: overallStatus === 'complete'
      ? 'Measured Task 04 main evidence evaluated.'
      : 'No complete empirical fitness results are claimed. Synthetic fixtures are used only by automated tests.',
    limitations: [
      'Task 05 does not start workload runs or modify Task 04 source evidence.',
      'Only five selected valid planned S0 pilot slots and five selected valid planned main slots per state can support evaluation.',
      'Retries are retained as run-table evidence and never count as independent observations.',
      'Dynamic main values are medians of the five selected run-level measurements; min, max, and range are retained.',
      'A missing intermediate state is not skipped when constructing transitions.',
      'A partial known constraint violation remains visible, while incomplete evidence cannot establish full admissibility or a complete F.',
      'Synthetic test fixtures are not research results.',
    ],
  };
}
