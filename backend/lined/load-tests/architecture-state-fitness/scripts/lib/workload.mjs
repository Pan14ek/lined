import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { mintAccessToken } from './jwt.mjs';

export function createRequestSequence(manifest) {
  return manifest.workload.map((entry) => ({
    lobby_id: entry.lobbyId,
    user_id: entry.ownerId,
  }));
}

export function requestSequenceHash(manifest) {
  const value = JSON.stringify({
    window: manifest.window,
    workload: createRequestSequence(manifest),
  });
  return createHash('sha256').update(value).digest('hex');
}

/** Writes a short-lived k6 input file. The token-bearing file is removed after the run. */
export function writeK6Workload({ manifest, secrets, directory }) {
  const ordered = [...manifest.workload].sort((left, right) => left.lobbyId - right.lobbyId);
  const content = {
    window: manifest.window,
    workload: ordered.map((entry) => ({
      lobbyId: entry.lobbyId,
      ownerId: entry.ownerId,
      token: mintAccessToken({
        userId: entry.ownerId,
        secretBase64: secrets.jwtSecret,
      }),
    })),
  };
  const filePath = path.join(directory, '.workload-with-tokens.json');
  fs.writeFileSync(filePath, JSON.stringify(content), { mode: 0o600, flag: 'wx' });
  return filePath;
}

export function removeK6Workload(filePath) {
  if (filePath && fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }
}
