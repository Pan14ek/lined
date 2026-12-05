#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import { collectStaticComplexity } from './lib/complexity-collector.mjs';
import {
  collectMetrics,
  defaultMetricsOutputDirectory,
  writeMetricsOutput,
} from './lib/metrics-collector.mjs';
import { OUTPUT_DIR } from './lib/task03-config.mjs';

function usage() {
  return `Task 04 architecture metrics collector

Usage:
  node scripts/metrics.mjs collect [--artifacts-dir PATH] [--output-dir PATH]
  node scripts/metrics.mjs static [--output-dir PATH]

The collector reads Task 03 output without changing it. The default artifact
directory is this worktree's output/; pass --artifacts-dir when the ignored
Task 03 evidence is in another worktree. The default output is a new timestamped
directory under output/metrics/.
`;
}

function parseOptions(args) {
  const options = {};
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--help' || argument === '-h') {
      options.help = true;
    } else if (argument === '--artifacts-dir' || argument === '--output-dir') {
      const value = args[index + 1];
      if (!value || value.startsWith('--')) {
        throw new Error(`${argument} requires a path.`);
      }
      options[argument === '--artifacts-dir' ? 'artifactsDir' : 'outputDir'] = value;
      index += 1;
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }
  return options;
}

function hasManifestFiles(artifactsDir) {
  const runsDir = path.join(artifactsDir, 'runs');
  if (!fs.existsSync(runsDir)) {
    return false;
  }
  const pending = [runsDir];
  while (pending.length > 0) {
    const current = pending.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const child = path.join(current, entry.name);
      if (entry.isDirectory()) {
        pending.push(child);
      } else if (entry.isFile() && entry.name === 'manifest.json') {
        return true;
      }
    }
  }
  return false;
}

function printCollectionSummary(result, outputFile) {
  const invalidCount = result.run_table.filter((row) => row.validity !== 'valid').length;
  const staticLine = result.static_metrics.states
    .map((state) => `${state.state}=${state.x5_complexity}`)
    .join(', ');
  const mainLine = result.main_state_summaries
    .map((state) => `${state.state} ${state.valid_comparable_main_run_count}/${state.expected_main_run_count} (${state.status})`)
    .join(', ');
  console.log(`Read-only Task 03 runs: ${result.run_table.length} (${invalidCount} evidence-invalid)`);
  console.log(`Static x5 complexity: ${staticLine}`);
  console.log(`Main samples: ${mainLine}`);
  console.log(`Output: ${outputFile}`);
}

async function main() {
  const [command = 'collect', ...args] = process.argv.slice(2);
  if (command === '--help' || command === '-h') {
    console.log(usage());
    return;
  }
  if (!['collect', 'static'].includes(command)) {
    throw new Error(`Unknown command: ${command}\n${usage()}`);
  }
  const options = parseOptions(args);
  if (options.help) {
    console.log(usage());
    return;
  }

  const outputDir = path.resolve(options.outputDir ?? defaultMetricsOutputDirectory());
  const staticMetrics = await collectStaticComplexity();
  if (command === 'static') {
    const outputFile = path.join(outputDir, 'static-complexity.json');
    fs.mkdirSync(outputDir, { recursive: true });
    if (fs.existsSync(outputFile)) {
      throw new Error(`Refusing to replace existing Task 04 output: ${outputFile}`);
    }
    fs.writeFileSync(outputFile, `${JSON.stringify(staticMetrics, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
    console.log(`Static x5 complexity: ${staticMetrics.states.map((state) => `${state.state}=${state.x5_complexity}`).join(', ')}`);
    console.log(`Output: ${outputFile}`);
    return;
  }

  const artifactsDir = path.resolve(options.artifactsDir ?? OUTPUT_DIR);
  if (!fs.existsSync(artifactsDir) || !hasManifestFiles(artifactsDir)) {
    throw new Error(`No Task 03 run manifests found under ${path.join(artifactsDir, 'runs')}. Pass --artifacts-dir to the worktree containing ignored evidence.`);
  }
  if (artifactsDir === outputDir) {
    throw new Error('Choose a separate --output-dir so the Task 03 evidence directory remains read-only.');
  }

  const result = await collectMetrics({ artifactsDir, staticMetrics });
  const outputFile = writeMetricsOutput(result, outputDir);
  printCollectionSummary(result, outputFile);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
