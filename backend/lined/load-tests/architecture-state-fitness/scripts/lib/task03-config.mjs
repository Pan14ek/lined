import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const HARNESS_DIR = path.resolve(HERE, '..', '..');
export const BACKEND_DIR = path.resolve(HARNESS_DIR, '..', '..');
export const REPO_DIR = path.resolve(BACKEND_DIR, '..', '..');
export const OUTPUT_DIR = path.join(HARNESS_DIR, 'output');
export const CONFIG_PATH = path.join(HARNESS_DIR, 'config', 'experiment.json');
export const COMPOSE_PATH = path.join(HARNESS_DIR, 'docker-compose.yml');
export const K6_SCRIPT_PATH = path.join(HARNESS_DIR, 'k6', 'load.js');
export const WORKLOAD_MANIFEST_PATH = path.join(OUTPUT_DIR, 'workload-manifest.json');
export const SECRETS_PATH = path.join(OUTPUT_DIR, 'secrets.local.json');
export const DB_CONTAINER_NAME = 'lined-architecture-state-fitness-db';
export const BACKEND_CONTAINER_NAME = 'lined-architecture-state-fitness-backend';
export const PROJECT_NAME = 'architecture-state-fitness';
export const BASE_URL = 'http://127.0.0.1:8080';
export const PROTOCOL = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));

const HASHED_FILES = [
  'config/experiment.json',
  'docker-compose.yml',
  'k6/load.js',
  'scripts/experiment.mjs',
  'scripts/lib/task03-config.mjs',
  'scripts/lib/calibration.mjs',
  'scripts/lib/docker-api.mjs',
  'scripts/lib/k6-evidence.mjs',
  'scripts/lib/runner.mjs',
  'scripts/lib/workload.mjs',
];

export function loadJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

export function ensureOutputDirectory() {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true, mode: 0o700 });
}

export function ensureFixture() {
  if (!fs.existsSync(WORKLOAD_MANIFEST_PATH)) {
    throw new Error(
      `${WORKLOAD_MANIFEST_PATH} is missing. Run Task 02 generation and endpoint validation, `
        + 'then stop the Task 02 host backend before running Task 03.',
    );
  }
  if (!fs.existsSync(SECRETS_PATH)) {
    throw new Error(`${SECRETS_PATH} is missing; Task 02 local JWT secrets are required.`);
  }

  const manifest = loadJson(WORKLOAD_MANIFEST_PATH);
  const secrets = loadJson(SECRETS_PATH);
  const expected = PROTOCOL.fixture_reference.checksum;
  if (manifest.checksum !== expected) {
    throw new Error(
      `Fixture checksum mismatch: expected Task 02 reference ${expected}, `
        + `found ${manifest.checksum ?? '(missing)'}. The expected checksum is fixed in `
        + 'config/experiment.json and must not be replaced with a generated value.',
    );
  }
  if (JSON.stringify(manifest.window) !== JSON.stringify(PROTOCOL.fixture_window)) {
    throw new Error('Fixture time window does not match the approved Task 02 UTC window.');
  }
  if (!Array.isArray(manifest.workload) || manifest.workload.length !== 1000) {
    throw new Error('Fixture workload manifest must contain exactly 1,000 lobby mappings.');
  }
  if (manifest.counts?.users !== 10000 || manifest.counts?.totalEvents !== 500000) {
    throw new Error('Fixture manifest counts do not match the validated Task 02 dataset.');
  }
  const lobbyIds = new Set();
  for (const entry of manifest.workload) {
    if (
      !Number.isInteger(entry.lobbyId)
      || !Number.isInteger(entry.ownerId)
      || !Array.isArray(entry.memberIds)
      || entry.memberIds.length !== 10
      || !entry.memberIds.includes(entry.ownerId)
      || entry.memberIds.some((id) => !Number.isInteger(id) || id < 1)
      || lobbyIds.has(entry.lobbyId)
    ) {
      throw new Error('Fixture workload contains an invalid or duplicate lobby mapping.');
    }
    lobbyIds.add(entry.lobbyId);
  }
  for (const key of ['jwtSecret', 'resetTokenSecret', 'rateLimitKeySecret']) {
    if (typeof secrets[key] !== 'string' || secrets[key].length < 32) {
      throw new Error(`Task 02 local secrets are missing or invalid (${key}).`);
    }
  }
  return { manifest, secrets };
}

export function computeConfigHash(targetRps, runParameters = {}) {
  const hash = createHash('sha256');
  for (const relativePath of HASHED_FILES) {
    const fullPath = path.join(HARNESS_DIR, relativePath);
    if (!fs.existsSync(fullPath)) {
      throw new Error(`Cannot hash experiment configuration; missing ${relativePath}.`);
    }
    hash.update(relativePath);
    hash.update('\0');
    hash.update(fs.readFileSync(fullPath));
    hash.update('\0');
  }
  hash.update(JSON.stringify({ target_rps: targetRps, ...runParameters }));
  return hash.digest('sha256');
}

export function canonicalWorkloadHash(manifest) {
  const rows = manifest.workload.map((entry) => ({
    lobby_id: entry.lobbyId,
    user_id: entry.ownerId,
  }));
  return createHash('sha256')
    .update(JSON.stringify({ window: manifest.window, rows }))
    .digest('hex');
}

export function composeArgs(...args) {
  return [
    'compose',
    '-p', PROJECT_NAME,
    '-f', COMPOSE_PATH,
    ...args,
  ];
}

export function shellSafeTimestamp(date = new Date()) {
  return date.toISOString().replaceAll(':', '').replaceAll('-', '').replaceAll('.', '');
}
