#!/usr/bin/env node
// Re-validates an already-generated dataset and recomputes its canonical checksum, without
// regenerating anything. If output/workload-manifest.json exists, the freshly computed checksum
// is compared against the one recorded at generation time -- this is the reproducibility check
// requested by Task 02 ("the same seed and configuration produce the same canonical checksum").
//
// Usage: node scripts/validate.mjs
import fs from 'node:fs';
import path from 'node:path';

import { copySqlIntoContainer, isContainerRunning, OUTPUT_DIR, runSqlFile } from './lib/db.mjs';

async function main() {
  if (!(await isContainerRunning())) {
    throw new Error(
      'Dedicated container is not running. Run scripts/generate.mjs first, or ' +
        '`docker compose -p architecture-state-fitness up -d` if it already has data.',
    );
  }

  await copySqlIntoContainer();

  console.log('Running sql/20-validate.sql ...');
  console.log(await runSqlFile('20-validate.sql'));

  console.log('Computing canonical checksum (sql/30-checksum.sql) ...');
  const checksum = (await runSqlFile('30-checksum.sql', { tuplesOnly: true })).trim();
  console.log(`checksum = ${checksum}`);

  const manifestPath = path.join(OUTPUT_DIR, 'workload-manifest.json');
  if (fs.existsSync(manifestPath)) {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (manifest.checksum === checksum) {
      console.log(`MATCH: checksum equals the one recorded at generation time (${manifest.checksum}).`);
    } else {
      console.error(
        `MISMATCH: manifest checksum ${manifest.checksum} != recomputed checksum ${checksum}`,
      );
      process.exitCode = 1;
    }
  } else {
    console.log('(no workload-manifest.json found to compare against)');
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
