#!/usr/bin/env node
// Exercises both Task 03 target GET endpoints against the running backend, authenticated as
// genuine fixture members, and checks the responses are meaningful (non-empty conflicts and
// free slots -- proving the fixture content, not just the auth plumbing, works) plus one
// privacy/membership negative case (an outsider gets 404, never a 200 with filtered data).
//
// Requires scripts/generate.mjs to have been run first (needs output/workload-manifest.json and
// output/secrets.local.json, and the backend it started still running on BACKEND_BASE_URL).
//
// Usage: node scripts/verify-endpoints.mjs
import fs from 'node:fs';
import path from 'node:path';

import { OUTPUT_DIR } from './lib/db.mjs';
import { BACKEND_BASE_URL } from './lib/backend.mjs';
import { mintAccessToken } from './lib/jwt.mjs';

function loadJson(name) {
  const file = path.join(OUTPUT_DIR, name);
  if (!fs.existsSync(file)) {
    throw new Error(`${file} not found -- run scripts/generate.mjs first.`);
  }
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

async function getJson(url, token) {
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  const bodyText = await res.text();
  let body;
  try {
    body = bodyText ? JSON.parse(bodyText) : null;
  } catch {
    body = bodyText;
  }
  return { status: res.status, body };
}

async function main() {
  const manifest = loadJson('workload-manifest.json');
  const secrets = loadJson('secrets.local.json');
  const { from, to } = manifest.window;

  // A small, deterministic sample across the 1000 lobbies: first, a middle one, and last.
  const sampleIds = [1, 500, 1000].filter((id) => id <= manifest.workload.length);
  let failures = 0;

  for (const lobbyId of sampleIds) {
    const entry = manifest.workload.find((w) => w.lobbyId === lobbyId);
    const memberId = entry.memberIds.find((id) => id !== entry.ownerId);
    const token = mintAccessToken({ userId: memberId, secretBase64: secrets.jwtSecret });

    const conflictsUrl =
      `${BACKEND_BASE_URL}/api/calendar/conflicts?lobbyId=${lobbyId}&start=${from}&end=${to}`;
    const conflicts = await getJson(conflictsUrl, token);
    const conflictsOk = conflicts.status === 200 && Array.isArray(conflicts.body)
      && conflicts.body.length > 0;
    console.log(
      `lobby ${lobbyId} /api/calendar/conflicts -> ${conflicts.status}, ` +
        `${Array.isArray(conflicts.body) ? conflicts.body.length : 'n/a'} conflict pairs ` +
        `[${conflictsOk ? 'OK' : 'FAIL'}]`,
    );
    if (!conflictsOk) {
      failures += 1;
    }

    const freeSlotsUrl = `${BACKEND_BASE_URL}/api/lobbies/${lobbyId}/free-slots?from=${from}&to=${to}`;
    const freeSlots = await getJson(freeSlotsUrl, token);
    const freeSlotsOk = freeSlots.status === 200 && Array.isArray(freeSlots.body)
      && freeSlots.body.length > 0;
    console.log(
      `lobby ${lobbyId} /api/lobbies/{id}/free-slots -> ${freeSlots.status}, ` +
        `${Array.isArray(freeSlots.body) ? freeSlots.body.length : 'n/a'} free slots ` +
        `[${freeSlotsOk ? 'OK' : 'FAIL'}]`,
    );
    if (!freeSlotsOk) {
      failures += 1;
    }
  }

  // Negative/privacy case: a user from a different lobby must receive 404, not a 200.
  const firstLobby = manifest.workload.find((w) => w.lobbyId === 1);
  const secondLobby = manifest.workload.find((w) => w.lobbyId === 2);
  if (firstLobby && secondLobby) {
    const outsiderId = secondLobby.memberIds[0];
    const outsiderToken = mintAccessToken({ userId: outsiderId, secretBase64: secrets.jwtSecret });
    const outsiderUrl =
      `${BACKEND_BASE_URL}/api/lobbies/${firstLobby.lobbyId}/free-slots?from=${from}&to=${to}`;
    const outsiderResult = await getJson(outsiderUrl, outsiderToken);
    const outsiderOk = outsiderResult.status === 404;
    console.log(
      `outsider (user ${outsiderId}, not a member of lobby 1) -> ${outsiderResult.status} ` +
        `[${outsiderOk ? 'OK' : 'FAIL'}]`,
    );
    if (!outsiderOk) {
      failures += 1;
    }
  }

  if (failures > 0) {
    console.error(`\n${failures} check(s) failed.`);
    process.exitCode = 1;
  } else {
    console.log('\nAll endpoint checks passed.');
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
