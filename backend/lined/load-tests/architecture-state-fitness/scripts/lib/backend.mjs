// Starts/stops the real Spring Boot backend pointed at the dedicated
// architecture-state-fitness database, so Flyway (not this harness) owns schema creation --
// identically to how the product and Task 03's k6 runs will use the same database -- and so the
// two target REST endpoints can be exercised for real by scripts/verify-endpoints.mjs.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { DB_NAME, HARNESS_DIR, HOST_PORT, OUTPUT_DIR } from './db.mjs';

/**
 * Best-effort lookup of a JDK 21 JAVA_HOME on macOS (`/usr/libexec/java_home -v 21`), matching
 * this project's `toolchain { languageVersion = JavaLanguageVersion.of(21) }`. Returns null when
 * the current JAVA_HOME already reports a Java 21.x version, when the lookup tool is unavailable
 * (non-macOS), or when no JDK 21 is installed -- callers then leave JAVA_HOME untouched and let
 * Gradle's own error surface the problem.
 *
 * @returns {string|null}
 */
function resolveJava21Home() {
  const currentHome = process.env.JAVA_HOME;
  if (currentHome) {
    try {
      const versionOutput = execFileSync(
        '/bin/sh', ['-c', `"${path.join(currentHome, 'bin', 'java')}" -version 2>&1`],
        { encoding: 'utf8' },
      );
      if (/version\s"21\./.test(versionOutput)) {
        return null;
      }
    } catch {
      // fall through to the java_home lookup below
    }
  }
  try {
    return execFileSync('/usr/libexec/java_home', ['-v', '21'], { encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

export const BACKEND_DIR = path.resolve(HARNESS_DIR, '..', '..');
export const BACKEND_PORT = 8099;
export const BACKEND_BASE_URL = `http://localhost:${BACKEND_PORT}`;
export const PID_FILE = path.join(OUTPUT_DIR, 'backend.pid');
export const LOG_FILE = path.join(OUTPUT_DIR, 'backend.log');

/**
 * Starts `./gradlew bootRun` against the dedicated fixture database in the background.
 * Flyway applies the baseline/seed/backfill migrations on startup, exactly as it would for any
 * other environment -- this harness never hand-applies migrations.
 *
 * @param {object} secrets
 * @param {string} secrets.jwtSecret base64, >=32 bytes (lined.security.jwt.secret)
 * @param {string} secrets.resetTokenSecret >=32 chars (lined.auth.reset-token-secret)
 * @param {string} secrets.rateLimitKeySecret >=32 chars (lined.rate-limit.key-secret)
 * @returns {Promise<number>} the spawned process id
 */
export async function startBackend(secrets) {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  // A raw fd (not a WriteStream) is required here: spawn() needs the fd open and valid at the
  // moment it is called, but WriteStream opens its fd asynchronously, which throws
  // ERR_INVALID_ARG_VALUE when passed directly as a stdio target.
  const logFd = fs.openSync(LOG_FILE, 'w');

  const java21Home = resolveJava21Home();
  const env = {
    ...process.env,
    // The Gradle 8.14 launcher cannot run on a JDK newer than it supports (observed: "Unsupported
    // class file major version 70" under a JDK 26 JAVA_HOME). Pin JAVA_HOME to a JDK 21 install
    // when one is available, matching this project's toolchain { languageVersion = 21 }; leave
    // the caller's JAVA_HOME alone otherwise so this stays portable across machines.
    ...(java21Home ? { JAVA_HOME: java21Home } : {}),
    SERVER_PORT: String(BACKEND_PORT),
    // This temporary host-side backend exists only so Flyway can create the real schema and so
    // JWTs minted by scripts/lib/jwt.mjs can be checked against the real security filter chain
    // while fixtures are provisioned/verified -- it is not one of Task 01's S0-S3 Docker images
    // and is never the backend Task 03 measures. Binding it to loopback keeps it unreachable
    // from outside this machine, matching the dedicated database's own loopback-only port.
    SERVER_ADDRESS: '127.0.0.1',
    SPRING_DATASOURCE_URL:
      `jdbc:postgresql://127.0.0.1:${HOST_PORT}/${DB_NAME}?options=-c%20TimeZone=UTC`,
    SPRING_DATASOURCE_USERNAME: 'fixture',
    SPRING_DATASOURCE_PASSWORD: 'fixture-local-only',
    LINED_JWT_SECRET: secrets.jwtSecret,
    LINED_PASSWORD_RESET_TOKEN_SECRET: secrets.resetTokenSecret,
    LINED_RATE_LIMIT_KEY_SECRET: secrets.rateLimitKeySecret,
    LINED_MAIL_ENABLED: 'false',
    LINED_RATE_LIMIT_ENABLED: 'false',
  };

  const child = spawn('./gradlew', ['bootRun', '--console=plain'], {
    cwd: BACKEND_DIR,
    env,
    stdio: ['ignore', logFd, logFd],
    detached: true,
  });
  child.unref();
  fs.closeSync(logFd);
  fs.writeFileSync(PID_FILE, String(child.pid));
  return child.pid;
}

/**
 * One-shot (non-polling) health check, used before starting a new backend to detect a
 * competing process already bound to {@link BACKEND_PORT} -- our own leftover from an unclean
 * shutdown, or something unrelated -- so callers can refuse to start a second `bootRun` with
 * freshly (re)generated secrets that process would not have.
 *
 * @returns {Promise<boolean>} true when something is already answering healthily
 */
export async function isHealthy() {
  try {
    const res = await fetch(`${BACKEND_BASE_URL}/actuator/health`);
    if (!res.ok) {
      return false;
    }
    const body = await res.json();
    return body.status === 'UP';
  } catch {
    return false;
  }
}

/**
 * Polls the backend's health endpoint until it reports UP or the timeout elapses.
 *
 * @param {number} [timeoutMs]
 */
export async function waitForHealthy(timeoutMs = 240_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BACKEND_BASE_URL}/actuator/health`);
      if (res.ok) {
        const body = await res.json();
        if (body.status === 'UP') {
          return;
        }
      }
    } catch {
      // backend not accepting connections yet; keep polling
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Error(
    `Backend did not become healthy within ${timeoutMs}ms. See ${LOG_FILE} for startup output.`,
  );
}

/** Stops a backend previously started by {@link startBackend}, if its PID file exists. */
export function stopBackend() {
  if (!fs.existsSync(PID_FILE)) {
    return false;
  }
  const pid = Number(fs.readFileSync(PID_FILE, 'utf8').trim());
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // already gone
    }
  }
  fs.rmSync(PID_FILE, { force: true });
  return true;
}
