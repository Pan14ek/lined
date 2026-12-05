import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CHECKSTYLE_VERSION, measureSourceTexts } from './complexity-collector.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

test('measurement Checkstyle config extracts every method and excludes constructors and initializers', async () => {
  const fixturePath = path.join(HERE, 'fixtures', 'ComplexityFixture.java');
  const sourceText = fs.readFileSync(fixturePath, 'utf8');
  const result = await measureSourceTexts([{
    state: 'SYNTHETIC',
    sourcePath: 'ComplexityFixture.java',
    sourceText,
  }]);

  assert.equal(CHECKSTYLE_VERSION, '10.20.0');
  assert.deepEqual(result.methods.map((method) => [method.method_name, method.complexity]), [
    ['straightLine', 1],
    ['oneDecision', 2],
    ['twoDecisionPoints', 3],
  ]);
  assert.equal(result.excluded_declarations.filter((item) => item.declaration_kind === 'constructor').length, 1);
  assert.equal(result.excluded_declarations.filter((item) => item.declaration_kind === 'initializer').length, 2);
});
