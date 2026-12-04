// Thin helpers around `docker compose` / `docker exec psql` for the dedicated
// architecture-state-fitness experiment database. No `pg` (or other npm) dependency is
// introduced: the actual data generation is plain, efficient, set-based SQL (see ../sql), and
// this file only shells out to docker/psql, consistent with the zero-dependency Node ESM scripts
// already used under backend/lined/load-tests/runtime-scenarios.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PROJECT_NAME = 'architecture-state-fitness';
export const CONTAINER_NAME = 'lined-architecture-state-fitness-db';
export const DB_NAME = 'architecture_state_fitness';
export const DB_USER = 'fixture';
export const HOST_PORT = 55432;
export const CONTAINER_SQL_DIR = '/fixture-sql';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const HARNESS_DIR = path.resolve(HERE, '..', '..');
export const SQL_DIR = path.join(HARNESS_DIR, 'sql');
export const OUTPUT_DIR = path.join(HARNESS_DIR, 'output');
export const COMPOSE_FILE = path.join(HARNESS_DIR, 'docker-compose.yml');

/**
 * Runs a command and resolves with its combined stdout, rejecting with stderr on nonzero exit.
 *
 * @param {string} cmd executable name
 * @param {string[]} args arguments
 * @param {object} [options] spawn options
 * @returns {Promise<string>} trimmed stdout
 */
export function run(cmd, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { ...options });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve(stdout.trim());
      } else {
        reject(new Error(`${cmd} ${args.join(' ')} exited with code ${code}\n${stderr}`));
      }
    });
  });
}

/** Brings up the dedicated, isolated Postgres container (idempotent). */
export async function composeUp() {
  await run('docker', [
    'compose', '-p', PROJECT_NAME, '-f', COMPOSE_FILE, 'up', '-d', '--wait',
  ]);
}

/**
 * Tears down the dedicated compose project.
 *
 * @param {boolean} removeVolume when true, also deletes the dedicated data volume
 */
export async function composeDown(removeVolume) {
  const args = ['compose', '-p', PROJECT_NAME, '-f', COMPOSE_FILE, 'down'];
  if (removeVolume) {
    args.push('-v');
  }
  await run('docker', args);
}

/** @returns {Promise<boolean>} whether the dedicated container is running */
export async function isContainerRunning() {
  try {
    const out = await run('docker', [
      'inspect', '-f', '{{.State.Running}}', CONTAINER_NAME,
    ]);
    return out === 'true';
  } catch {
    return false;
  }
}

/** Copies this harness's sql/ directory into the dedicated container. */
export async function copySqlIntoContainer() {
  await run('docker', ['exec', CONTAINER_NAME, 'mkdir', '-p', CONTAINER_SQL_DIR]);
  await run('docker', ['cp', `${SQL_DIR}/.`, `${CONTAINER_NAME}:${CONTAINER_SQL_DIR}`]);
}

/**
 * Runs one SQL file (already copied into the container) in its own transaction and returns
 * combined stdout (including RAISE NOTICE output and any result rows, tuples-only is NOT set so
 * callers get normal psql tabular output for diagnostics).
 *
 * @param {string} fileName file name under sql/, e.g. "20-validate.sql"
 * @param {object} [opts]
 * @param {boolean} [opts.tuplesOnly] pass -t -A to get a bare scalar result
 */
export async function runSqlFile(fileName, opts = {}) {
  const args = [
    'exec', CONTAINER_NAME, 'psql',
    '-v', 'ON_ERROR_STOP=1',
    '--single-transaction',
    '-U', DB_USER,
    '-d', DB_NAME,
  ];
  if (opts.tuplesOnly) {
    args.push('-t', '-A');
  }
  args.push('-f', `${CONTAINER_SQL_DIR}/${fileName}`);
  return run('docker', args);
}

/**
 * Runs an arbitrary ad-hoc SQL statement against the dedicated database.
 *
 * @param {string} sql statement text
 * @param {object} [opts]
 * @param {boolean} [opts.tuplesOnly]
 */
export async function runSqlInline(sql, opts = {}) {
  const args = [
    'exec', CONTAINER_NAME, 'psql',
    '-v', 'ON_ERROR_STOP=1',
    '-U', DB_USER,
    '-d', DB_NAME,
  ];
  if (opts.tuplesOnly) {
    args.push('-t', '-A');
  }
  args.push('-c', sql);
  return run('docker', args);
}
