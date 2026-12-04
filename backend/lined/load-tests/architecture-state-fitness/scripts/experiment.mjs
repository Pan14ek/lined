#!/usr/bin/env node
import {
  buildAllImages,
  runCalibrationAmendment,
  runCalibration,
  runDiagnostic,
  runRepeatedPhase,
  runSmoke,
} from './lib/runner.mjs';

function parseFlags(args) {
  const values = new Map();
  const switches = new Set();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg.startsWith('--')) {
      continue;
    }
    const [key, inline] = arg.slice(2).split('=', 2);
    if (inline !== undefined) {
      values.set(key, inline);
    } else if (args[index + 1] && !args[index + 1].startsWith('--')) {
      values.set(key, args[index + 1]);
      index += 1;
    } else {
      switches.add(key);
    }
  }
  return { values, switches };
}

function usage() {
  return `Usage:
  node scripts/experiment.mjs build-images
  node scripts/experiment.mjs smoke --all
  node scripts/experiment.mjs smoke --state S0,S1,S2,S3
  node scripts/experiment.mjs calibrate [--resume]
  node scripts/experiment.mjs calibrate --amendment A1 [--resume]
  node scripts/experiment.mjs diagnose [--rps 25]
  node scripts/experiment.mjs repeated --phase pilot [--resume]
  node scripts/experiment.mjs repeated --phase main [--resume]

Smoke runs are short protocol checks and are never scientific results.`;
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const flags = parseFlags(args);
  if (command === 'build-images') {
    console.log(JSON.stringify(await buildAllImages(), null, 2));
    return;
  }
  if (command === 'smoke') {
    const states = flags.values.has('state')
      ? flags.values.get('state').split(',').map((state) => state.trim()).filter(Boolean)
      : undefined;
    console.log(JSON.stringify(await runSmoke({ states }), null, 2));
    return;
  }
  if (command === 'calibrate') {
    const amendment = flags.values.get('amendment');
    const result = amendment
      ? await runCalibrationAmendment({ amendment, resume: flags.switches.has('resume') })
      : await runCalibration({ resume: flags.switches.has('resume') });
    console.log(JSON.stringify(result, null, 2));
    if (result.selected_aggregate_rps === null) {
      process.exitCode = 2;
    }
    return;
  }
  if (command === 'diagnose') {
    const targetRps = Number(flags.values.get('rps') ?? 25);
    const result = await runDiagnostic({ targetRps });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (command === 'repeated') {
    const phase = flags.values.get('phase');
    if (!phase) {
      throw new Error('--phase pilot or --phase main is required.');
    }
    console.log(JSON.stringify(await runRepeatedPhase({
      phase,
      resume: flags.switches.has('resume'),
    }), null, 2));
    return;
  }
  console.log(usage());
  if (command) {
    process.exitCode = 2;
  }
}

main().catch((error) => {
  console.error(error.stack ?? error.message);
  process.exitCode = 1;
});
