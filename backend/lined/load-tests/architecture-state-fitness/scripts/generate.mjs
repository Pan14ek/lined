#!/usr/bin/env node
// Generates the deterministic architecture-state-fitness fixture dataset end to end:
//   1. Start the dedicated, isolated Postgres container (docker-compose.yml).
//   2. Start the real backend against it so Flyway applies the real schema (baseline + seed +
//      billing backfill) -- this harness never hand-applies migrations.
//   3. Run sql/10-generate.sql (bulk, set-based inserts; bypasses the HTTP API entirely for
//      speed -- see README.md "Why direct SQL").
//   4. Run sql/20-validate.sql and sql/30-checksum.sql.
//   5. Write output/workload-manifest.json (gitignored) with the seed, window, counts,
//      checksum, generator/schema version, and the lobby -> members mapping Task 03 needs.
//
// Usage: node scripts/generate.mjs
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import {
  composeUp,
  copySqlIntoContainer,
  hasExistingDataset,
  HARNESS_DIR,
  OUTPUT_DIR,
  runSqlFile,
  runSqlInline,
} from './lib/db.mjs';
import {
  startBackend, waitForHealthy, isHealthy, BACKEND_BASE_URL, LOG_FILE,
} from './lib/backend.mjs';
import { generateLocalSecret } from './lib/jwt.mjs';

const execFileAsync = promisify(execFile);

const FIXED_SEED = 424242;
const WINDOW_START = '2026-01-01T00:00:00Z';
const WINDOW_END = '2026-01-08T00:00:00Z';
const EXPECTED_COUNTS = {
  users: 10000,
  lobbies: 1000,
  lobbyMembers: 10000,
  membersPerLobby: 10,
  eventsPerUser: 50,
  totalEvents: 500000,
};

async function gitDescribe() {
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: HARNESS_DIR,
    });
    const { stdout: statusOut } = await execFileAsync(
      'git', ['status', '--porcelain', '--', HARNESS_DIR], { cwd: HARNESS_DIR },
    );
    const dirty = statusOut.trim().length > 0 ? '-dirty' : '';
    return `${stdout.trim()}${dirty}`;
  } catch {
    return 'unknown';
  }
}

async function schemaVersion() {
  const out = await runSqlInline(
    "SELECT string_agg(version || ':' || checksum, ',' ORDER BY installed_rank) " +
      'FROM flyway_schema_history;',
    { tuplesOnly: true },
  );
  return out.trim();
}

async function workloadMapping() {
  const out = await runSqlInline(
    'SELECT l.id, l.owner_id, ' +
      "string_agg(lm.user_id::text, ',' ORDER BY lm.user_id) " +
      'FROM lobbies l JOIN lobby_members lm ON lm.lobby_id = l.id ' +
      'WHERE l.id BETWEEN 1 AND 1000 GROUP BY l.id, l.owner_id ORDER BY l.id;',
    { tuplesOnly: true },
  );
  return out
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [lobbyId, ownerId, memberIds] = line.split('|');
      return {
        lobbyId: Number(lobbyId),
        ownerId: Number(ownerId),
        memberIds: memberIds.split(',').map(Number),
      };
    });
}

async function main() {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });

  console.log('[1/6] Starting dedicated Postgres container...');
  await composeUp();

  if (await hasExistingDataset()) {
    throw new Error(
      'A fixture dataset is already present in the dedicated database. Run scripts/reset.mjs ' +
        'first, or scripts/validate.mjs to re-check/re-verify the existing dataset without ' +
        'regenerating it. Refusing to proceed so this never overwrites secrets.local.json or ' +
        'starts a competing backend process while real fixture data already exists.',
    );
  }
  if (await isHealthy()) {
    throw new Error(
      `Something is already answering healthily at ${BACKEND_BASE_URL}/actuator/health -- ` +
        'likely a backend this harness started in a previous run that was not stopped cleanly. ' +
        'Run scripts/stop-backend.mjs first. Refusing to proceed so this never starts a second, ' +
        'competing backend process with freshly (re)generated secrets the running one does ' +
        'not have.',
    );
  }

  console.log('[2/6] Generating ephemeral local-only secrets (never committed)...');
  const secrets = {
    jwtSecret: generateLocalSecret(),
    resetTokenSecret: generateLocalSecret(),
    rateLimitKeySecret: generateLocalSecret(),
  };
  fs.writeFileSync(
    path.join(OUTPUT_DIR, 'secrets.local.json'),
    JSON.stringify(secrets, null, 2),
  );

  console.log('[3/6] Starting backend (./gradlew bootRun) against the dedicated database...');
  await startBackend(secrets);
  console.log(`      Waiting for ${BACKEND_BASE_URL}/actuator/health (log: ${LOG_FILE})...`);
  await waitForHealthy();
  console.log('      Backend is healthy; Flyway migrations applied.');

  console.log('[4/6] Generating fixture dataset (sql/10-generate.sql)...');
  await copySqlIntoContainer();
  const startedAt = Date.now();
  await runSqlFile('10-generate.sql');
  const generationMs = Date.now() - startedAt;
  console.log(`      Generation completed in ${(generationMs / 1000).toFixed(1)}s.`);

  console.log('[5/6] Validating dataset (sql/20-validate.sql)...');
  const validateOutput = await runSqlFile('20-validate.sql');
  console.log(validateOutput);

  console.log('      Computing canonical checksum (sql/30-checksum.sql)...');
  const checksum = (await runSqlFile('30-checksum.sql', { tuplesOnly: true })).trim();
  console.log(`      checksum = ${checksum}`);

  console.log('[6/6] Writing workload manifest...');
  const mapping = await workloadMapping();
  const manifest = {
    generatedAt: new Date().toISOString(),
    seed: FIXED_SEED,
    window: { from: WINDOW_START, to: WINDOW_END },
    counts: EXPECTED_COUNTS,
    checksum,
    generatorVersion: await gitDescribe(),
    schemaVersion: await schemaVersion(),
    generationDurationMs: generationMs,
    workload: mapping,
  };
  const manifestPath = path.join(OUTPUT_DIR, 'workload-manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

  console.log('');
  console.log('Dataset ready.');
  console.log(`  Manifest:  ${manifestPath}`);
  console.log(`  Checksum:  ${checksum}`);
  console.log(`  Backend:   ${BACKEND_BASE_URL} (still running; stop with scripts/stop-backend.mjs)`);
  console.log('  Next:      node scripts/verify-endpoints.mjs');
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
