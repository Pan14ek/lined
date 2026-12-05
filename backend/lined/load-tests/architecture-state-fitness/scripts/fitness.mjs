#!/usr/bin/env node

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPilotThresholdConfiguration, evaluateTask04Metrics } from './lib/fitness-evaluator.mjs';
import {
  buildFitnessOutputs,
  writeFitnessOutputs,
  writePilotThresholdConfiguration,
} from './lib/fitness-output.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function usage() {
  return 'Task 05 architecture-state fitness evaluator\n\n'
    + 'Freeze pilot thresholds before main measurements:\n'
    + '  node scripts/fitness.mjs freeze-pilot \\\n'
    + '    --metrics-file /absolute/path/to/pilot-only-metrics-collection.json \\\n'
    + '    --output-file /absolute/path/to/pilot-thresholds.json\n\n'
    + 'Evaluate also requires --pilot-thresholds-sha256 <digest-recorded-before-main>.\n'
    + 'Evaluate final evidence using the saved thresholds and recorded SHA-256:\n'
    + '  node scripts/fitness.mjs evaluate \\\n'
    + '    --metrics-file /absolute/path/to/metrics-collection.json \\\n'
    + '    --pilot-thresholds-file /absolute/path/to/pilot-thresholds.json \\\n'
    + '    --output-dir /absolute/path/to/new/fitness-output\n\n'
    + 'The freeze-pilot command requires five valid S0 pilot runs and refuses input containing\n'
    + 'main runs. It writes the threshold configuration exclusively. The evaluator verifies\n'
    + 'the saved file hash against --pilot-thresholds-sha256, pilot evidence, values, provenance and freeze time.\n'
    + 'Task 04 evidence remains read-only. Evaluation output must be new or empty.\n';
}

function parseOptions(args) {
  const options = {};
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--help' || argument === '-h') {
      options.help = true;
      continue;
    }
    if (!['--metrics-file', '--output-dir', '--output-file', '--pilot-thresholds-file',
      '--pilot-thresholds-sha256'].includes(argument)) {
      throw new Error('Unknown argument: ' + argument);
    }
    const value = args[index + 1];
    if (!value || value.startsWith('--')) throw new Error(argument + ' requires a value.');
    if (argument !== '--pilot-thresholds-sha256' && !path.isAbsolute(value)) {
      throw new Error(argument + ' must be an absolute path.');
    }
    const optionName = {
      '--metrics-file': 'metricsFile',
      '--output-dir': 'outputDir',
      '--output-file': 'outputFile',
      '--pilot-thresholds-file': 'pilotThresholdsFile',
      '--pilot-thresholds-sha256': 'pilotThresholdsSha256',
    }[argument];
    options[optionName] = value;
    index += 1;
  }
  return options;
}

export function readTask04MetricsFile(filePath) {
  const absolutePath = path.resolve(filePath);
  const bytes = fs.readFileSync(absolutePath);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const document = JSON.parse(bytes.toString('utf8'));
  return { absolutePath, bytes, sha256, document };
}

export function readPilotThresholdConfiguration(filePath) {
  const absolutePath = path.resolve(filePath);
  const bytes = fs.readFileSync(absolutePath);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const configuration = JSON.parse(bytes.toString('utf8'));
  return { absolutePath, bytes, sha256, configuration };
}

async function main() {
  const [command = 'evaluate', ...args] = process.argv.slice(2);
  if (command === '--help' || command === '-h') {
    console.log(usage());
    return;
  }
  if (!['evaluate', 'freeze-pilot'].includes(command)) {
    throw new Error('Unknown command: ' + command + '\n' + usage());
  }
  const options = parseOptions(args);
  if (options.help) {
    console.log(usage());
    return;
  }
  if (!options.metricsFile) throw new Error('--metrics-file is required.\n' + usage());
  const input = readTask04MetricsFile(options.metricsFile);
  if (command === 'freeze-pilot') {
    if (!options.outputFile) throw new Error('--output-file is required for freeze-pilot.\n' + usage());
    const configuration = createPilotThresholdConfiguration(input.document, {
      sourceTask04Sha256: input.sha256,
    });
    const outputFile = writePilotThresholdConfiguration(configuration, options.outputFile, input.absolutePath);
    const outputBytes = fs.readFileSync(outputFile);
    const outputSha256 = createHash('sha256').update(outputBytes).digest('hex');
    console.log('Pilot threshold configuration frozen.');
    console.log('Source Task 04 SHA-256: ' + input.sha256);
    console.log('Pilot evidence SHA-256: ' + configuration.pilot_evidence_sha256);
    console.log('Configuration SHA-256: ' + outputSha256);
    console.log('Saved to: ' + outputFile);
    return;
  }
  if (!options.outputDir) throw new Error('--output-dir is required for evaluate.\n' + usage());
  if (options.pilotThresholdsFile && !options.pilotThresholdsSha256) {
    throw new Error('--pilot-thresholds-sha256 is required with --pilot-thresholds-file.\n' + usage());
  }
  if (!options.pilotThresholdsFile && options.pilotThresholdsSha256) {
    throw new Error('--pilot-thresholds-sha256 requires --pilot-thresholds-file.\n' + usage());
  }

  const frozen = options.pilotThresholdsFile
    ? readPilotThresholdConfiguration(options.pilotThresholdsFile)
    : null;
  const evaluation = evaluateTask04Metrics(input.document, {
    inputPath: input.absolutePath,
    inputSha256: input.sha256,
    frozenPilotThresholds: frozen?.configuration ?? null,
    pilotThresholdConfigSha256: frozen?.sha256 ?? null,
    expectedPilotThresholdConfigSha256: options.pilotThresholdsSha256 ?? null,
    pilotThresholdConfigPath: frozen?.absolutePath ?? null,
  });
  const outputs = buildFitnessOutputs(evaluation);
  const written = writeFitnessOutputs(outputs, options.outputDir, input.absolutePath);
  console.log('Task 05 evaluation: ' + evaluation.status);
  console.log('Task 04 input SHA-256: ' + input.sha256);
  console.log('Output files: ' + written.length);
  console.log('Output directory: ' + path.resolve(options.outputDir));
  if (evaluation.validity.validation_reasons.length > 0) {
    console.log('Validation reasons: ' + evaluation.validity.validation_reasons.join(', '));
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(HERE, 'fitness.mjs')) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
