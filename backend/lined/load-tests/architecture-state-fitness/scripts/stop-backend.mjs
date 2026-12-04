#!/usr/bin/env node
// Stops the backend started by scripts/generate.mjs, without touching the database container
// or its data. Usage: node scripts/stop-backend.mjs
import { stopBackend } from './lib/backend.mjs';

if (stopBackend()) {
  console.log('Backend stopped.');
} else {
  console.log('No backend.pid found; nothing to stop.');
}
