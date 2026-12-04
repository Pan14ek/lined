#!/usr/bin/env node
// Safely resets the isolated architecture-state-fitness experiment dataset.
//
// Default mode truncates the fixture tables (sql/40-reset.sql, which itself refuses to run
// unless connected to the `architecture_state_fitness` database) and leaves the container and
// volume in place, ready for an immediate `node scripts/generate.mjs`.
//
// --full additionally removes the dedicated container and its dedicated volume
// (`docker compose down -v`), for a completely clean slate.
//
// This script only ever targets the dedicated container name
// "lined-architecture-state-fitness-db" / database "architecture_state_fitness" created by this
// directory's docker-compose.yml -- never a shared, development, staging or production database.
//
// Usage: node scripts/reset.mjs [--full]
import {
  assertManagedContainer, composeDown, copySqlIntoContainer, isContainerRunning, runSqlFile,
} from './lib/db.mjs';
import { stopBackend } from './lib/backend.mjs';

async function main() {
  const full = process.argv.includes('--full');

  console.log('Stopping backend (if running)...');
  stopBackend();

  if (!(await isContainerRunning())) {
    console.log('Dedicated container is not running; nothing to truncate.');
  } else {
    // Verifies, at the Docker level, that this container actually carries this harness's own
    // compose-project label -- not just that its name matches -- before any destructive
    // statement runs against it (see assertManagedContainer's own docs for why name alone is
    // not a safe enough identity check).
    await assertManagedContainer();
    console.log('Truncating fixture data (sql/40-reset.sql)...');
    await copySqlIntoContainer();
    console.log(await runSqlFile('40-reset.sql'));
  }

  if (full) {
    await assertManagedContainer();
    console.log('Removing dedicated container and volume (docker compose down -v)...');
    await composeDown(true);
  }

  console.log('Reset complete.');
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
