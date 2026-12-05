#!/usr/bin/env node

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateTask04Metrics } from './lib/fitness-evaluator.mjs';
import { buildFitnessOutputs, writeFitnessOutputs } from './lib/fitness-output.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function usage() {
  return 'Task 05 architecture-state fitness evaluator\n\n'
    + 'Usage:\n'
    + '  node scripts/fitness.mjs evaluate \\\n'
    + '    --metrics-file /absolute/path/to/metrics-collection.json \\\n'
    + '    --output-dir /absolute/path/to/new/fitness-output\n\n'
    + 'The evaluator reads Task 04 evidence without changing it. Output must be a new or empty\n'
    + 'directory separate from the input directory. Existing non-empty output is never replaced.\n';
}

function parseOptions(args) {
  const options = {};
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--help' || argument === '-h') {
      options.help = true;
      continue;
    }
    if (argument !== '--metrics-file' && argument !== '--output-dir') {
      throw new Error('Unknown argument: ' + argument);
    }
    const value = args[index + 1];
    if (!value || value.startsWith('--')) throw new Error(argument + ' requires an absolute path.');
    if (!path.isAbsolute(value)) throw new Error(argument + ' must be an absolute path.');
    options[argument === '--metrics-file' ? 'metricsFile' : 'outputDir'] = value;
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

async function main() {
  const [command = 'evaluate', ...args] = process.argv.slice(2);
  if (command === '--help' || command === '-h') {
    console.log(usage());
    return;
  }
  if (command !== 'evaluate') throw new Error('Unknown command: ' + command + '\n' + usage());
  const options = parseOptions(args);
  if (options.help) {
    console.log(usage());
    return;
  }
  if (!options.metricsFile || !options.outputDir) {
    throw new Error('Both --metrics-file and --output-dir are required.\n' + usage());
  }

  const input = readTask04MetricsFile(options.metricsFile);
  const evaluation = evaluateTask04Metrics(input.document, {
    inputPath: input.absolutePath,
    inputSha256: input.sha256,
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
