const ROC_RANK_GROUPS = Object.freeze([
  Object.freeze(['x4']),
  Object.freeze(['x1', 'x2']),
  Object.freeze(['x3']),
  Object.freeze(['x5']),
]);

function gcd(left, right) {
  let a = left < 0n ? -left : left;
  let b = right < 0n ? -right : right;
  while (b !== 0n) [a, b] = [b, a % b];
  return a || 1n;
}

function rational(numerator, denominator = 1n) {
  if (denominator === 0n) throw new Error('A rational denominator cannot be zero.');
  const sign = denominator < 0n ? -1n : 1n;
  const divisor = gcd(numerator, denominator);
  return { numerator: (numerator / divisor) * sign, denominator: (denominator / divisor) * sign };
}

function addRational(left, right) {
  return rational(
    left.numerator * right.denominator + right.numerator * left.denominator,
    left.denominator * right.denominator,
  );
}

function divideRational(value, divisor) {
  return rational(value.numerator, value.denominator * BigInt(divisor));
}

function lcm(left, right) {
  return (left / gcd(left, right)) * right;
}

function positionalRocWeights(count) {
  const weights = [];
  for (let rank = 1; rank <= count; rank += 1) {
    let sum = rational(0n);
    for (let position = rank; position <= count; position += 1) {
      sum = addRational(sum, rational(1n, BigInt(position)));
    }
    weights.push(divideRational(sum, count));
  }
  return weights;
}

export function rankOrderCentroidWeights(rankGroups) {
  if (!Array.isArray(rankGroups) || rankGroups.length === 0
    || rankGroups.some((group) => !Array.isArray(group) || group.length === 0)) {
    throw new Error('ROC ranking must contain non-empty tied-rank groups.');
  }
  const metricIds = rankGroups.flat();
  if (metricIds.some((id) => typeof id !== 'string' || id.length === 0)
    || new Set(metricIds).size !== metricIds.length) {
    throw new Error('ROC ranking metric identifiers must be unique non-empty strings.');
  }

  const positions = positionalRocWeights(metricIds.length);
  const exact = {};
  let rank = 0;
  for (const group of rankGroups) {
    const tiedPositions = positions.slice(rank, rank + group.length);
    const sum = tiedPositions.reduce((total, item) => addRational(total, item), rational(0n));
    const average = divideRational(sum, group.length);
    for (const id of group) exact[id] = average;
    rank += group.length;
  }

  const denominator = Object.values(exact)
    .reduce((common, item) => lcm(common, item.denominator), 1n);
  return Object.fromEntries(metricIds.map((id) => {
    const item = exact[id];
    const numerator = item.numerator * (denominator / item.denominator);
    return [id, {
      numerator: numerator.toString(),
      denominator: denominator.toString(),
      fraction: numerator.toString() + '/' + denominator.toString(),
      value: Number(numerator) / Number(denominator),
    }];
  }));
}

export function validateWeights(weights, metricIds, tolerance = 1e-12) {
  if (!Array.isArray(metricIds) || metricIds.length === 0) {
    throw new Error('At least one metric identifier is required to validate weights.');
  }
  const values = Array.isArray(weights) ? weights : metricIds.map((id) => weights?.[id]);
  if (values.length !== metricIds.length
    || values.some((value) => typeof value !== 'number' || !Number.isFinite(value) || value < 0)) {
    throw new Error('Weights must provide one finite nonnegative number per metric.');
  }
  const sum = values.reduce((total, value) => total + value, 0);
  if (Math.abs(sum - 1) > tolerance) throw new Error('Weights must sum to one.');
  return values;
}

export function createExperimentModel(approvedAggregateRps) {
  const rateIsApprovedNumber = typeof approvedAggregateRps === 'number'
    && Number.isInteger(approvedAggregateRps)
    && approvedAggregateRps > 0;
  const b3 = rateIsApprovedNumber ? 3400 / (0.99 * approvedAggregateRps) : null;
  const roc = rankOrderCentroidWeights(ROC_RANK_GROUPS);
  const metrics = [
    { id: 'x1', field: 'x1_ms', name: 'Conflict detection P95 response time', unit: 'ms', optimizationDirection: 'lower', boundDirection: 'upper', bound: 1000, normalization: { lower: 0, upper: 2000 }, weight: roc.x1.value, weightFraction: roc.x1.fraction, rank: '2–3 tied' },
    { id: 'x2', field: 'x2_ms', name: 'Free-slot calculation P95 response time', unit: 'ms', optimizationDirection: 'lower', boundDirection: 'upper', bound: 1000, normalization: { lower: 0, upper: 2000 }, weight: roc.x2.value, weightFraction: roc.x2.fraction, rank: '2–3 tied' },
    { id: 'x3', field: 'x3_cpu_ms_per_success', name: 'Backend and database CPU time per successful HTTP request', unit: 'CPU ms/request', optimizationDirection: 'lower', boundDirection: 'upper', bound: b3, normalization: b3 === null ? null : { lower: 0, upper: 2 * b3 }, weight: roc.x3.value, weightFraction: roc.x3.fraction, rank: '4' },
    { id: 'x4', field: 'x4_error_pct', name: 'Failed HTTP request rate', unit: '%', optimizationDirection: 'lower', boundDirection: 'upper', bound: 1, normalization: { lower: 0, upper: 2 }, weight: roc.x4.value, weightFraction: roc.x4.fraction, rank: '1' },
    { id: 'x5', field: 'x5_complexity', name: 'Maximum method-level cyclomatic complexity', unit: 'count', optimizationDirection: 'lower', boundDirection: 'upper', bound: 10, normalization: { lower: 1, upper: 19 }, weight: roc.x5.value, weightFraction: roc.x5.fraction, rank: '5' },
  ];
  return {
    approved_aggregate_rps: rateIsApprovedNumber ? approvedAggregateRps : null,
    cpu_bound_formula: '3400 / (0.99 * R)',
    x3_bound: b3,
    metrics,
    roc_weights: Object.fromEntries(metrics.map((metric) => [metric.id, metric.weight])),
    roc_weight_fractions: Object.fromEntries(metrics.map((metric) => [metric.id, metric.weightFraction])),
    equal_weights: Object.fromEntries(metrics.map((metric) => [metric.id, 1 / metrics.length])),
  };
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function clip(value, lower, upper) {
  return Math.min(upper, Math.max(lower, value));
}

export function evaluateMetric(spec, value) {
  if (!spec || typeof spec !== 'object' || typeof spec.id !== 'string') {
    throw new Error('A metric specification with an id is required.');
  }
  if (!finiteNumber(value)) throw new Error('Metric ' + spec.id + ' must have a finite numeric value.');
  if (!finiteNumber(spec.bound) || !['upper', 'lower'].includes(spec.boundDirection)) {
    return { id: spec.id, value, deviation: null, normalizedFitness: null, admissible: null, status: 'bound_unavailable' };
  }
  const lower = spec.normalization?.lower;
  const upper = spec.normalization?.upper;
  if (!finiteNumber(lower) || !finiteNumber(upper) || lower >= upper
    || spec.bound < lower || spec.bound > upper) {
    throw new Error('Metric ' + spec.id + ' has invalid bounds or normalization interval.');
  }
  if (!['lower', 'higher'].includes(spec.optimizationDirection)) {
    throw new Error('Metric ' + spec.id + ' has an invalid optimization direction.');
  }

  const deviation = spec.boundDirection === 'upper' ? spec.bound - value : value - spec.bound;
  const rawFitness = spec.optimizationDirection === 'lower'
    ? (upper - value) / (upper - lower)
    : (value - lower) / (upper - lower);
  return {
    id: spec.id,
    value,
    deviation,
    normalizedFitness: clip(rawFitness, 0, 1),
    admissible: deviation >= 0,
    status: 'complete',
  };
}

export function evaluateStateMetrics(metricSpecs, valuesById, weights, weightIds) {
  if (!Array.isArray(metricSpecs) || metricSpecs.length === 0) {
    throw new Error('At least one metric specification is required.');
  }
  const ids = metricSpecs.map((metric) => metric.id);
  const validatedWeights = weights === null || weights === undefined
    ? null
    : validateWeights(weights, weightIds ?? ids);
  const metrics = metricSpecs.map((spec) => {
    const value = valuesById?.[spec.id];
    if (value === null || value === undefined) {
      return { id: spec.id, value: null, deviation: null, normalizedFitness: null, admissible: null, status: 'observation_missing' };
    }
    return evaluateMetric(spec, value);
  });
  const knownViolations = metrics.filter((item) => item.admissible === false).map((item) => item.id);
  const allMetricsKnown = metrics.every((item) => item.status === 'complete');
  const fitnessAvailable = allMetricsKnown && validatedWeights !== null;
  const fitness = fitnessAvailable
    ? metrics.reduce((sum, metric, index) => sum + validatedWeights[index] * metric.normalizedFitness, 0)
    : null;
  const admissibility = knownViolations.length > 0
    ? { classification: 'Inadmissible', complete: allMetricsKnown, known_violations: knownViolations }
    : allMetricsKnown
      ? { classification: 'Admissible', complete: true, known_violations: [] }
      : { classification: null, complete: false, known_violations: [] };
  return {
    metrics,
    fitness,
    fitness_status: fitnessAvailable ? 'complete' : 'incomplete',
    admissibility,
  };
}

export function classifyAggregateDirection(delta) {
  if (!finiteNumber(delta)) return null;
  if (delta > 0) return 'Improvement';
  if (delta < 0) return 'Deterioration';
  return 'Stable';
}

export function classifyTransition(deltaDeviations, epsilons) {
  if (!Array.isArray(deltaDeviations) || !Array.isArray(epsilons)
    || deltaDeviations.length !== epsilons.length || deltaDeviations.length === 0) {
    throw new Error('Transition deltas and thresholds must be non-empty arrays of equal length.');
  }
  const positive = [];
  const negative = [];
  let complete = true;
  for (let index = 0; index < deltaDeviations.length; index += 1) {
    const delta = deltaDeviations[index];
    const epsilon = epsilons[index];
    if (!finiteNumber(delta) || !finiteNumber(epsilon) || epsilon < 0) {
      complete = false;
      continue;
    }
    if (delta > epsilon) positive.push(index);
    else if (delta < -epsilon) negative.push(index);
  }
  if (!complete) return { classification: null, positive, negative, status: 'incomplete' };
  const classification = positive.length > 0
    ? negative.length > 0 ? 'Mixed Changes' : 'Improvement'
    : negative.length > 0 ? 'Deterioration' : 'Stable';
  return { classification, positive, negative, status: 'complete' };
}

export function calculatePilotRanges(pilotValuesByMetric) {
  const thresholds = {};
  for (const [metricId, values] of Object.entries(pilotValuesByMetric ?? {})) {
    if (!Array.isArray(values) || values.length !== 5
      || values.some((value) => !finiteNumber(value))) {
      thresholds[metricId] = {
        value: null,
        minimum: null,
        maximum: null,
        pilot_values: Array.isArray(values) ? values : [],
        status: 'incomplete_five_run_pilot',
      };
      continue;
    }
    const minimum = Math.min(...values);
    const maximum = Math.max(...values);
    thresholds[metricId] = {
      value: maximum - minimum,
      minimum,
      maximum,
      pilot_values: [...values],
      status: 'complete',
    };
  }
  thresholds.x5 = {
    value: 0,
    minimum: null,
    maximum: null,
    pilot_values: [],
    status: 'deterministic_static_metric',
  };
  return thresholds;
}

export const EXPERIMENT_RANK_GROUPS = ROC_RANK_GROUPS;
