#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { OUTPUT_DIR } from './lib/task03-config.mjs';
import { reevaluateCalibrationA2, verifyFrozenA2 } from './lib/calibration-amendment-a2.mjs';

function parseArguments(args) {
  const options = { verify: false, dryRun: false, help: false, outputDir: OUTPUT_DIR };
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--verify-frozen') {
      options.verify = true;
    } else if (argument === '--dry-run') {
      options.dryRun = true;
    } else if (argument === '--help' || argument === '-h') {
      options.help = true;
    } else if (argument === '--output-dir') {
      const value = args[index + 1];
      if (!value || value.startsWith('--')) {
        throw new Error('--output-dir requires an artifact output directory.');
      }
      options.outputDir = path.resolve(value);
      index += 1;
    } else {
      throw new Error('Unknown argument: ' + argument);
    }
  }
  return options;
}

function usage() {
  return [
    'Usage:',
    '  node scripts/reevaluate-calibration-a2.mjs [--output-dir <artifact-output>]',
    '  node scripts/reevaluate-calibration-a2.mjs --dry-run [--output-dir <artifact-output>]',
    '  node scripts/reevaluate-calibration-a2.mjs --verify-frozen [--output-dir <artifact-output>]',
    '',
    'Re-evaluation reads existing calibration evidence only. It never runs k6 or Docker.',
  ].join('\n');
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) {
    console.log(usage());
    return;
  }
  const outcome = options.verify
    ? verifyFrozenA2(options.outputDir)
    : await reevaluateCalibrationA2({ outputDir: options.outputDir, dryRun: options.dryRun });
  if (options.verify) {
    console.log(JSON.stringify(outcome, null, 2));
    return;
  }
  console.log(JSON.stringify({
    decision: outcome.result.decision,
    selected_aggregate_rps: outcome.result.selected_aggregate_rps,
    candidates_verified: outcome.result.candidates.length,
    measurements_performed: outcome.result.measurements_performed,
    dry_run: outcome.dry_run ?? false,
    result_path: outcome.result_path,
    frozen_path: outcome.frozen_path,
    task03_frozen_contract: outcome.task03_frozen_contract ?? null,
    task04_provenance_contract: outcome.task04_provenance_contract ?? null,
  }, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.stack ?? error.message);
    process.exitCode = 1;
  });
}
