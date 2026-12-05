import fs from 'node:fs';
import path from 'node:path';

function csvCell(value) {
  if (value === null || value === undefined) return '';
  const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
  return /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
}

function toCsv(headers, rows) {
  return [headers.map(csvCell).join(','), ...rows.map((row) =>
    headers.map((header) => csvCell(row[header])).join(','))].join('\n') + '\n';
}

function stateMetricsCsv(evaluation) {
  const rows = [];
  for (const state of evaluation.states) {
    for (const metric of state.metrics) {
      rows.push({
        state: state.state,
        state_status: state.status,
        admissibility: state.state_admissibility.classification,
        admissibility_complete: state.state_admissibility.complete,
        metric_id: metric.id,
        metric_name: metric.name,
        value: metric.value,
        unit: metric.unit,
        minimum: metric.minimum,
        maximum: metric.maximum,
        range: metric.range,
        bound_direction: metric.bound_direction,
        admissible_bound: metric.admissible_bound,
        signed_deviation: metric.signed_deviation,
        normalized_fitness: metric.normalized_fitness,
        individual_pass: metric.individual_pass,
        violation_magnitude: metric.violation_magnitude === null ? 'null' : metric.violation_magnitude,
        roc_weight: metric.weight_roc,
        roc_weight_fraction: metric.weight_roc_fraction,
        equal_weight: 1 / evaluation.configuration.metrics.length,
        metric_status: metric.status,
      });
    }
  }
  return toCsv([
    'state', 'state_status', 'admissibility', 'admissibility_complete', 'metric_id', 'metric_name',
    'value', 'unit', 'minimum', 'maximum', 'range', 'bound_direction', 'admissible_bound',
    'signed_deviation', 'normalized_fitness', 'individual_pass', 'violation_magnitude',
    'roc_weight', 'roc_weight_fraction', 'equal_weight', 'metric_status',
  ], rows);
}

function transitionsCsv(evaluation) {
  const rows = evaluation.transitions.map((transition) => {
    const row = {
      from_state: transition.from_state,
      to_state: transition.to_state,
      status: transition.status,
      comparison_eligible: transition.comparison_eligible,
      comparison_status: transition.comparison_status,
      classification: transition.classification,
      positive_change_metrics: transition.positive_change_metrics,
      negative_change_metrics: transition.negative_change_metrics,
      delta_fitness_roc: transition.delta_fitness_roc,
      aggregate_direction_roc: transition.aggregate_direction_roc,
      delta_fitness_equal_weights: transition.delta_fitness_equal_weights,
      aggregate_direction_equal_weights: transition.aggregate_direction_equal_weights,
    };
    for (const id of ['x1', 'x2', 'x3', 'x4', 'x5']) {
      row['delta_d_' + id] = transition.delta_deviations?.[id] ?? null;
      row['delta_f_' + id] = transition.delta_normalized_fitness?.[id] ?? null;
      row['epsilon_' + id] = evaluation.configuration.pilot_change_thresholds?.[id]?.value ?? null;
    }
    return row;
  });
  const metricHeaders = ['x1', 'x2', 'x3', 'x4', 'x5']
    .flatMap((id) => ['delta_d_' + id, 'delta_f_' + id, 'epsilon_' + id]);
  return toCsv([
    'from_state', 'to_state', 'status', 'comparison_eligible', 'comparison_status',
    'classification', 'positive_change_metrics',
    'negative_change_metrics', ...metricHeaders, 'delta_fitness_roc', 'aggregate_direction_roc',
    'delta_fitness_equal_weights', 'aggregate_direction_equal_weights',
  ], rows);
}

function approachComparisonCsv(evaluation) {
  const rows = [];
  for (const state of evaluation.approach_comparison.state_comparison) {
    for (const approach of ['threshold_only', 'aggregate_only', 'proposed_method']) {
      rows.push({ state: state.state, approach, output: state[approach] });
    }
  }
  return toCsv(['state', 'approach', 'output'], rows);
}

function weightSensitivityCsv(evaluation) {
  return toCsv([
    'state', 'comparison_eligible', 'comparison_status',
    'generalized_fitness_roc', 'generalized_fitness_equal_weights',
    'delta_fitness_roc', 'delta_fitness_equal_weights', 'aggregate_direction_roc',
    'aggregate_direction_equal_weights', 'aggregate_direction_differs',
  ], evaluation.weight_sensitivity.states);
}

function formatNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? Number(value.toFixed(6)).toString() : '—';
}

function markdownTable(headers, rows) {
  const cell = (value) => String(value ?? '—').replaceAll('|', '\\|').replaceAll('\n', ' ');
  return [
    '| ' + headers.join(' | ') + ' |',
    '| ' + headers.map(() => '---').join(' | ') + ' |',
    ...rows.map((row) => '| ' + row.map(cell).join(' | ') + ' |'),
  ].join('\n');
}

function reportMarkdown(evaluation) {
  const lines = [
    '# Task 05 fitness evaluation',
    '',
    '**Evaluation status:** ' + evaluation.status.toUpperCase(),
    '',
    '## Input provenance',
    '',
    '- Task 04 schema: ' + String(evaluation.provenance.task04_schema_version ?? 'missing'),
    '- Input file: ' + String(evaluation.provenance.input_path ?? 'not recorded'),
    '- Input SHA-256: ' + String(evaluation.provenance.input_sha256 ?? 'not available'),
    '- Fixture checksum: ' + String(evaluation.provenance.fixture_reference_checksum ?? 'missing'),
    '- Read-only input: ' + String(evaluation.provenance.task04_input_is_read_only),
    '',
    '## Evidence validity',
    '',
    '- Task 04 original calibration decision: ' + String(
      evaluation.provenance.calibration_decisions?.original?.decision ?? 'not available',
    ) + '; selected rate: ' + String(
      evaluation.provenance.calibration_decisions?.original?.selected_aggregate_rps ?? 'none',
    ) + '.',
    '- Task 04 amendments: ' + (
      evaluation.provenance.calibration_decisions?.amendments?.length
        ? evaluation.provenance.calibration_decisions.amendments.map((item) =>
          String(item.source ?? 'amendment') + '=' + String(item.decision ?? 'not available')
          + ', rate=' + String(item.selected_aggregate_rps ?? 'none')).join('; ')
        : 'none recorded'
    ) + '.',
    '- Reported pilot run IDs: '
      + (evaluation.configuration.pilot_change_thresholds.provenance.reported_selected_run_ids.join(', ') || 'none')
      + '; accepted IDs: '
      + (evaluation.configuration.pilot_change_thresholds.provenance.selected_run_ids.join(', ') || 'none')
      + '; missing slots: '
      + (evaluation.configuration.pilot_change_thresholds.provenance.slot_details
        .filter((slot) => slot.status === 'missing').map((slot) => slot.run_slot).join(', ') || 'none'),
    '- Saved pilot thresholds: ' + evaluation.configuration.pilot_change_thresholds.status
      + '; configuration SHA-256: '
      + String(evaluation.configuration.pilot_change_thresholds.provenance.configuration_sha256 ?? 'not supplied')
      + '; expected pre-main SHA-256: '
      + String(evaluation.configuration.pilot_change_thresholds.provenance.expected_configuration_sha256 ?? 'not supplied')
      + '; digest match: '
      + String(evaluation.configuration.pilot_change_thresholds.provenance.configuration_sha256_matches_expected)
      + '; frozen at: '
      + String(evaluation.configuration.pilot_change_thresholds.provenance.configuration_frozen_at_utc ?? 'not recorded')
      + '; source Task 04 SHA-256: '
      + String(evaluation.configuration.pilot_change_thresholds.provenance.source_task04_sha256 ?? 'not recorded')
      + '; pilot evidence SHA-256: '
      + String(evaluation.configuration.pilot_change_thresholds.provenance.pilot_evidence_sha256 ?? 'not recorded'),
    '',
    markdownTable(['Evidence', 'Status'], [
      ['Formal calibration', evaluation.validity.formal_calibration],
      ['Fixture identity', evaluation.validity.fixture_identity],
      ['Five-run S0 pilot', evaluation.validity.pilot_evidence],
      ['Five-run main samples', evaluation.validity.main_evidence],
    ]),
    '',
    evaluation.validity.validation_reasons.length > 0
      ? 'Validation reasons: ' + evaluation.validity.validation_reasons.join(', ')
      : 'No evidence validation errors were reported.',
    '',
    '## Frozen model configuration',
    '',
    '- Approved aggregate rate R: ' + (evaluation.configuration.approved_aggregate_rps ?? 'unavailable'),
    '- CPU bound b3: ' + formatNumber(evaluation.configuration.x3_bound) + ' CPU ms/request',
    '- Formula: ' + evaluation.configuration.cpu_bound_formula,
    '- ROC weights in x1–x5 order: ' + evaluation.configuration.roc_weight_fractions.x1 + ', '
      + evaluation.configuration.roc_weight_fractions.x2 + ', '
      + evaluation.configuration.roc_weight_fractions.x3 + ', '
      + evaluation.configuration.roc_weight_fractions.x4 + ', '
      + evaluation.configuration.roc_weight_fractions.x5 + '.',
    '- Epsilon is the selected five-run S0 pilot range for x1–x4; x5 epsilon is zero.',
    '',
    markdownTable(['Metric', 'Unit', 'Bound', 'Normalization', 'ROC weight', 'Pilot epsilon'], [
      ...evaluation.configuration.metrics.map((metric) => [
        metric.id,
        metric.unit,
        metric.bound === null ? 'unavailable' : formatNumber(metric.bound),
        metric.normalization === null ? 'unavailable'
          : '[' + formatNumber(metric.normalization.lower) + ', ' + formatNumber(metric.normalization.upper) + ']',
        metric.weightFraction,
        evaluation.configuration.pilot_change_thresholds?.[metric.id]?.value === null
          || evaluation.configuration.pilot_change_thresholds?.[metric.id]?.value === undefined
          ? 'unavailable'
          : formatNumber(evaluation.configuration.pilot_change_thresholds[metric.id].value),
      ]),
    ]),
    '',
    '## State results',
    '',
    markdownTable(
      ['State', 'Evidence', 'Admissibility', 'x1 ms', 'x2 ms', 'x3 CPU ms/request', 'x4 %', 'x5', 'F ROC', 'F equal'],
      evaluation.states.map((state) => [
        state.state,
        state.status,
        state.state_admissibility.classification ?? 'undetermined',
        ...state.metrics.map((metric) => formatNumber(metric.value)),
        formatNumber(state.generalized_fitness_roc),
        formatNumber(state.generalized_fitness_equal_weights),
      ]),
    ),
    '',
    markdownTable(
      ['State', 'Task 04 status', 'Selected main run IDs', 'Missing slots', 'Unqualified slots', 'Ambiguous slots', 'Evidence reasons'],
      evaluation.states.map((state) => [
        state.state,
        state.sample.task04_status,
        state.selected_main_run_ids.join(', ') || 'none',
        state.sample.task04_missing_planned_slots.join(', ') || 'none',
        state.sample.task04_unqualified_planned_slots.join(', ') || 'none',
        state.sample.task04_ambiguous_duplicate_valid_attempts.length
          ? JSON.stringify(state.sample.task04_ambiguous_duplicate_valid_attempts)
          : 'none',
        state.evidence_reasons.join('; ') || 'none',
      ]),
    ),
    '',
    'Dynamic values are Task 04 five-run medians; x5 is deterministic static evidence. Min, max, and range are in state-metrics.csv. Fitness remains calculable when a constraint is violated, while incomplete required evidence leaves F null.',
    '',
    '## Consecutive state transitions',
    '',
    markdownTable(
      ['Transition', 'Comparison status', 'Proposed class', 'P', 'N', 'Delta F ROC', 'ROC direction', 'Delta F equal', 'Equal direction'],
      evaluation.transitions.map((transition) => [
        transition.from_state === null ? '—' : transition.from_state + ' → ' + transition.to_state,
        transition.comparison_status ?? transition.status,
        transition.classification ?? transition.status,
        transition.positive_change_metrics?.join(', ') ?? '—',
        transition.negative_change_metrics?.join(', ') ?? '—',
        formatNumber(transition.delta_fitness_roc),
        transition.aggregate_direction_roc ?? '—',
        formatNumber(transition.delta_fitness_equal_weights),
        transition.aggregate_direction_equal_weights ?? '—',
      ]),
    ),
    '',
    'Transitions use only consecutive S0 → S1 → S2 → S3 states. S0 has no previous-state deltas. Missing states are not bridged.',
    '',
    '## Evaluation approaches',
    '',
    markdownTable(['Approach', 'Available information'], [
      ['Threshold-only', evaluation.approach_comparison.approaches.threshold_only.join('; ')],
      ['Aggregate-only', evaluation.approach_comparison.approaches.aggregate_only.join('; ')],
      ['Proposed method', evaluation.approach_comparison.approaches.proposed_method.join('; ')],
    ]),
    '',
    'The proposed method exposes information absent from threshold-only: '
      + evaluation.approach_comparison.proposed_information_not_in_threshold_only.join('; ') + '.',
    '',
    'It exposes information absent from aggregate-only: '
      + evaluation.approach_comparison.proposed_information_not_in_aggregate_only.join('; ') + '.',
    '',
    'Observed patterns from actual selected main evidence: '
      + (evaluation.actual_main_patterns.length === 0
        ? 'none established from the available measurements.'
        : evaluation.actual_main_patterns.map((item) =>
          item.pattern + ' (' + item.transition + ')').join('; ') + '.'),
    '',
    evaluation.approach_comparison.empirical_claim,
    '',
    '## Equal-weight sensitivity',
    '',
    markdownTable(['State', 'Comparison status', 'F ROC', 'F equal', 'Delta ROC', 'Delta equal', 'Direction ROC', 'Direction equal', 'Different'], [
      ...evaluation.weight_sensitivity.states.map((item) => [
        item.state,
        item.comparison_status,
        formatNumber(item.generalized_fitness_roc),
        formatNumber(item.generalized_fitness_equal_weights),
        formatNumber(item.delta_fitness_roc),
        formatNumber(item.delta_fitness_equal_weights),
        item.aggregate_direction_roc ?? '—',
        item.aggregate_direction_equal_weights ?? '—',
        item.aggregate_direction_differs === null ? 'undetermined' : String(item.aggregate_direction_differs),
      ]),
    ]),
    '',
    'Equal weights reuse the same measurements, bounds, normalization intervals, and pilot epsilon. No weights were optimized and no extra workload was run.',
    '',
    '## Limitations',
    '',
    ...evaluation.limitations.map((item) => '- ' + item),
    '',
    'Automated tests use clearly labeled synthetic fixtures only. They verify the implementation and are not empirical research results.',
    '',
  ];
  return lines.join('\n');
}

function measuredMainSvg(evaluation) {
  const colors = ['#2563eb', '#16a34a', '#ea580c', '#9333ea'];
  const metrics = evaluation.configuration.metrics.slice(0, 4);
  const groups = [];
  metrics.forEach((metric, metricIndex) => {
    const values = evaluation.states.map((state) =>
      state.metrics.find((item) => item.id === metric.id)?.value ?? null);
    const observed = values.filter((value) => typeof value === 'number' && Number.isFinite(value));
    if (observed.length < 2) return;
    const minimum = Math.min(...observed);
    const maximum = Math.max(...observed);
    const spread = maximum === minimum ? 1 : maximum - minimum;
    const xStart = 120;
    const xStep = 170;
    const yStart = 82 + metricIndex * 175;
    const plotHeight = 105;
    const points = values.map((value, stateIndex) => value === null ? null : ({
      x: xStart + stateIndex * xStep,
      y: yStart + plotHeight - ((value - minimum) / spread) * plotHeight,
      state: evaluation.states[stateIndex].state,
      value,
    }));
    const lineParts = [];
    let segment = [];
    for (const point of points) {
      if (point) segment.push(point);
      else if (segment.length > 0) {
        lineParts.push(segment);
        segment = [];
      }
    }
    if (segment.length > 0) lineParts.push(segment);
    const polylines = lineParts.map((items) => '<polyline fill="none" stroke="' + colors[metricIndex]
      + '" stroke-width="3" points="' + items.map((point) => point.x + ',' + point.y).join(' ') + '"/>').join('');
    const marks = points.filter(Boolean).map((point) => '<circle cx="' + point.x + '" cy="' + point.y
      + '" r="5" fill="' + colors[metricIndex] + '"><title>' + point.state + ': ' + point.value
      + ' ' + metric.unit + '</title></circle>').join('');
    const labels = evaluation.states.map((state, stateIndex) => '<text x="' + (xStart + stateIndex * xStep)
      + '" y="' + (yStart + plotHeight + 22) + '" text-anchor="middle" font-size="12">'
      + state.state + '</text>').join('');
    groups.push('<g><text x="24" y="' + (yStart - 20) + '" font-size="13" font-weight="bold">'
      + metric.id + ' ' + metric.name + ' (' + metric.unit + ')</text>' + polylines + marks + labels + '</g>');
  });
  if (groups.length === 0) return null;
  const height = groups.length * 175 + 70;
  return '<svg xmlns="http://www.w3.org/2000/svg" width="820" height="' + height + '" viewBox="0 0 820 '
    + height + '"><title>Measured Task 04 main-state medians</title>'
    + '<text x="24" y="28" font-size="15">Actual main measurements only; each metric uses its own scale.</text>'
    + groups.join('') + '</svg>\n';
}

export function buildFitnessOutputs(evaluation) {
  const outputs = {
    'fitness-configuration.json': JSON.stringify({
      schema_version: 'task05-fitness-configuration-v1',
      source_input: evaluation.provenance,
      status: evaluation.status,
      frozen_model: evaluation.configuration,
      selected_run_ids: {
        pilot_s0: evaluation.provenance.selected_pilot_run_ids,
        main_by_state: evaluation.provenance.selected_main_run_ids_by_state,
      },
      validity: evaluation.validity,
    }, null, 2) + '\n',
    'fitness-evaluation.json': JSON.stringify(evaluation, null, 2) + '\n',
    'state-metrics.csv': stateMetricsCsv(evaluation),
    'state-transitions.csv': transitionsCsv(evaluation),
    'approach-comparison.csv': approachComparisonCsv(evaluation),
    'weight-sensitivity.csv': weightSensitivityCsv(evaluation),
    'report.md': reportMarkdown(evaluation),
  };
  const svg = measuredMainSvg(evaluation);
  if (svg !== null) outputs['main-measurements.svg'] = svg;
  return outputs;
}

export function writeFitnessOutputs(outputs, outputDir, inputFile) {
  const directory = path.resolve(outputDir);
  const source = path.resolve(inputFile);
  const relativeInput = path.relative(directory, source);
  const sourceDirectory = path.dirname(source);
  const outputRelativeToSource = path.relative(sourceDirectory, directory);
  const outputIsInsideSource = outputRelativeToSource === ''
    || (!path.isAbsolute(outputRelativeToSource)
      && !outputRelativeToSource.startsWith('..' + path.sep) && outputRelativeToSource !== '..');
  const sourceIsInsideOutput = relativeInput === ''
    || (!path.isAbsolute(relativeInput)
      && !relativeInput.startsWith('..' + path.sep) && relativeInput !== '..');
  if (outputIsInsideSource || sourceIsInsideOutput) {
    throw new Error('Choose a separate new output directory outside the Task 04 input directory.');
  }
  if (fs.existsSync(directory)) {
    const existing = fs.readdirSync(directory);
    if (existing.length > 0) throw new Error('Refusing to write into a non-empty output directory: ' + directory);
  }
  fs.mkdirSync(directory, { recursive: true });
  const written = [];
  for (const [name, contents] of Object.entries(outputs)) {
    const target = path.join(directory, name);
    fs.writeFileSync(target, contents, { encoding: 'utf8', flag: 'wx' });
    written.push(target);
  }
  return written;
}

export function writePilotThresholdConfiguration(configuration, outputFile, inputFile) {
  const target = path.resolve(outputFile);
  const source = path.resolve(inputFile);
  if (target === source) throw new Error('Pilot thresholds must be saved to a separate file.');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(configuration, null, 2) + '\n', {
    encoding: 'utf8',
    flag: 'wx',
  });
  return target;
}
