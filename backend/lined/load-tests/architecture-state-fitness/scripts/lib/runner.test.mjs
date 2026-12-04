import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { assertCalibrationResultFileResumable } from './runner.mjs';

test('calibration resume preserves a completed result pinned by an amendment hash', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lined-calibration-immutability-'));
  const resultPath = path.join(directory, 'calibration', 'result.json');
  const amendmentPath = path.join(directory, 'calibration', 'amendment-A1.json');
  const originalBytes = `${JSON.stringify({
    phase: 'calibration',
    complete: true,
    selected_aggregate_rps: null,
    generated_at_utc: '2026-12-04T00:00:00.000Z',
  }, null, 2)}\n`;
  const originalHash = createHash('sha256').update(originalBytes).digest('hex');
  const amendmentBytes = `${JSON.stringify({ original_result_sha256: originalHash }, null, 2)}\n`;

  try {
    fs.mkdirSync(path.dirname(resultPath), { recursive: true });
    fs.writeFileSync(resultPath, originalBytes);
    fs.writeFileSync(amendmentPath, amendmentBytes);

    assert.throws(
      () => assertCalibrationResultFileResumable(resultPath, true),
      /immutable.*--resume.*amendment/i,
    );
    assert.equal(fs.readFileSync(resultPath, 'utf8'), originalBytes);
    assert.equal(fs.readFileSync(amendmentPath, 'utf8'), amendmentBytes);
    assert.equal(createHash('sha256').update(fs.readFileSync(resultPath)).digest('hex'), originalHash);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
