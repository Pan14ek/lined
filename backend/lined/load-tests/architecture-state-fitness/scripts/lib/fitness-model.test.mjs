import assert from 'node:assert/strict';
import test from 'node:test';
import {
  calculatePilotRanges,
  classifyAggregateDirection,
  classifyTransition,
  createExperimentModel,
  evaluateMetric,
  evaluateStateMetrics,
  rankOrderCentroidWeights,
  validateWeights,
} from './fitness-model.mjs';

function metric({
  id = 'm',
  boundDirection = 'upper',
  optimizationDirection = 'lower',
  bound = 10,
  lower = 0,
  upper = 20,
} = {}) {
  return {
    id,
    boundDirection,
    optimizationDirection,
    bound,
    normalization: { lower, upper },
  };
}

test('signed deviations support upper and lower admissible bounds, including the boundary', () => {
  const upper = evaluateMetric(metric({ bound: 10 }), 10);
  const lower = evaluateMetric(metric({ boundDirection: 'lower', bound: 5 }), 5);
  assert.equal(upper.deviation, 0);
  assert.equal(upper.admissible, true);
  assert.equal(lower.deviation, 0);
  assert.equal(lower.admissible, true);
  assert.equal(evaluateMetric(metric({ boundDirection: 'lower', bound: 5 }), 4).admissible, false);
});

test('Min-Max normalization supports both optimization directions', () => {
  const lowerBetter = evaluateMetric(metric({ optimizationDirection: 'lower' }), 4);
  const higherBetter = evaluateMetric(metric({ optimizationDirection: 'higher' }), 16);
  assert.equal(lowerBetter.normalizedFitness, 0.8);
  assert.equal(higherBetter.normalizedFitness, 0.8);
});

test('normalization clips values without erasing signed constraint violations', () => {
  const belowInterval = evaluateMetric(metric({ bound: 5, lower: 0, upper: 10 }), 12);
  const aboveInterval = evaluateMetric(metric({ boundDirection: 'lower', optimizationDirection: 'higher', bound: 5, lower: 0, upper: 10 }), -2);
  assert.equal(belowInterval.normalizedFitness, 0);
  assert.equal(belowInterval.deviation, -7);
  assert.equal(belowInterval.admissible, false);
  assert.equal(aboveInterval.normalizedFitness, 0);
  assert.equal(aboveInterval.deviation, -7);
  assert.equal(aboveInterval.admissible, false);
  assert.equal(evaluateMetric(metric({ bound: 10 }), -5).normalizedFitness, 1);
});

test('ROC weights preserve exact values and average the tied latency ranks', () => {
  const model = createExperimentModel(10);
  assert.deepEqual(model.roc_weight_fractions, {
    x1: '62/300',
    x2: '62/300',
    x3: '27/300',
    x4: '137/300',
    x5: '12/300',
  });
  const tied = rankOrderCentroidWeights([['a'], ['b', 'c'], ['d']]);
  assert.equal(tied.b.value, tied.c.value);
  assert.ok(Math.abs(tied.a.value + tied.b.value + tied.c.value + tied.d.value - 1) < 1e-12);
});

test('weights accept valid external inputs and reject invalid values or totals', () => {
  assert.deepEqual(validateWeights({ a: 0.25, b: 0.75 }, ['a', 'b']), [0.25, 0.75]);
  assert.throws(() => validateWeights([-0.1, 1.1], ['a', 'b']), /nonnegative/);
  assert.throws(() => validateWeights([0.4, 0.4], ['a', 'b']), /sum to one/);
  assert.throws(() => validateWeights([0.5, Number.NaN], ['a', 'b']), /finite/);
});

test('generalized fitness is the direct weighted sum with no intermediate aggregation', () => {
  const specs = [metric({ id: 'a', bound: 10, upper: 20 }), metric({ id: 'b', bound: 10, upper: 20 })];
  const result = evaluateStateMetrics(specs, { a: 4, b: 12 }, [0.25, 0.75]);
  assert.equal(result.metrics[0].normalizedFitness, 0.8);
  assert.equal(result.metrics[1].normalizedFitness, 0.4);
  assert.equal(result.fitness, 0.5);
});

test('missing and invalid numeric observations are distinct from a genuine numeric zero', () => {
  const spec = metric({ id: 'x' });
  const missing = evaluateStateMetrics([spec], { x: null }, [1]);
  assert.equal(missing.fitness, null);
  assert.equal(missing.metrics[0].status, 'observation_missing');
  assert.equal(evaluateMetric(spec, 0).value, 0);
  for (const invalid of [undefined, '0', '', false, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => evaluateMetric(spec, invalid), /finite numeric/);
  }
});

test('experiment configuration keeps percentage units and does not choose an unapproved rate', () => {
  const approved = createExperimentModel(10);
  const x4 = approved.metrics.find((item) => item.id === 'x4');
  assert.equal(x4.unit, '%');
  assert.equal(x4.bound, 1);
  assert.equal(evaluateMetric(x4, 0.5).normalizedFitness, 0.75);
  assert.equal(createExperimentModel(null).x3_bound, null);
  assert.equal(createExperimentModel(0).approved_aggregate_rps, null);
  assert.equal(createExperimentModel(-5).x3_bound, null);
});

test('an aggregate improvement can coexist with an individual constraint violation', () => {
  const specs = [
    metric({ id: 'a', bound: 10, upper: 20 }),
    metric({ id: 'b', bound: 10, upper: 20 }),
  ];
  const baseline = evaluateStateMetrics(specs, { a: 9, b: 10 }, [0.1, 0.9]);
  const destination = evaluateStateMetrics(specs, { a: 11, b: 0 }, [0.1, 0.9]);
  assert.equal(destination.fitness > baseline.fitness, true);
  assert.deepEqual(destination.admissibility.known_violations, ['a']);
  assert.equal(destination.admissibility.classification, 'Inadmissible');
});

test('deterioration can occur while all constraints remain admissible', () => {
  const specs = [metric({ id: 'a' }), metric({ id: 'b' })];
  const previous = evaluateStateMetrics(specs, { a: 2, b: 2 }, [0.5, 0.5]);
  const next = evaluateStateMetrics(specs, { a: 4, b: 4 }, [0.5, 0.5]);
  assert.equal(previous.admissibility.classification, 'Admissible');
  assert.equal(next.admissibility.classification, 'Admissible');
  assert.equal(classifyAggregateDirection(next.fitness - previous.fitness), 'Deterioration');
  assert.equal(classifyTransition([-2, -2], [0, 0]).classification, 'Deterioration');
});

test('admissibility and transition classification are independent', () => {
  const states = [
    evaluateStateMetrics([metric({ id: 'a' })], { a: 12 }, [1]),
    evaluateStateMetrics([metric({ id: 'a' })], { a: 9 }, [1]),
  ];
  assert.equal(states[0].admissibility.classification, 'Inadmissible');
  assert.equal(states[1].admissibility.classification, 'Admissible');
  assert.equal(classifyTransition([3], [0]).classification, 'Improvement');
});

test('pilot thresholds are exactly the five-run range and static epsilon is zero', () => {
  const ranges = calculatePilotRanges({ x1: [7, 9, 8, 5, 11], x2: [0, 0, 0, 0, 0], x3: [10, 12] });
  assert.equal(ranges.x1.value, 6);
  assert.equal(ranges.x1.minimum, 5);
  assert.equal(ranges.x1.maximum, 11);
  assert.equal(ranges.x2.value, 0);
  assert.equal(ranges.x3.value, null);
  assert.equal(ranges.x3.status, 'incomplete_five_run_pilot');
  assert.equal(ranges.x5.value, 0);
});

test('changes exactly equal to epsilon are excluded and all four classes are available', () => {
  assert.deepEqual(classifyTransition([2, -3], [2, 3]), {
    classification: 'Stable', positive: [], negative: [], status: 'complete',
  });
  assert.equal(classifyTransition([2.01, 0], [2, 0]).classification, 'Improvement');
  assert.equal(classifyTransition([-2.01, 0], [2, 0]).classification, 'Deterioration');
  assert.equal(classifyTransition([2.01, -2.01], [2, 2]).classification, 'Mixed Changes');
});

test('partial transition evidence retains known P and N members without claiming a class', () => {
  const result = classifyTransition([3, null, -4], [2, 0, 2]);
  assert.equal(result.status, 'incomplete');
  assert.equal(result.classification, null);
  assert.deepEqual(result.positive, [0]);
  assert.deepEqual(result.negative, [2]);
});
