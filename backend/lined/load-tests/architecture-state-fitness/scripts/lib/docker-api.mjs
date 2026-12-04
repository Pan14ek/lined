import http from 'node:http';
import os from 'node:os';
import { spawn } from 'node:child_process';

import { run } from './db.mjs';
import {
  BACKEND_CONTAINER_NAME,
  DB_CONTAINER_NAME,
  PROJECT_NAME,
} from './task03-config.mjs';

let dockerEndpointPromise;

async function dockerEndpoint() {
  if (!dockerEndpointPromise) {
    dockerEndpointPromise = (async () => {
      const context = await run('docker', ['context', 'show']);
      const rawHost = await run('docker', [
        'context', 'inspect', context, '--format', '{{json .Endpoints.docker.Host}}',
      ]);
      const host = JSON.parse(rawHost);
      const parsed = new URL(host);
      if (parsed.protocol !== 'unix:') {
        throw new Error(`Docker Engine API needs a local Unix socket, found ${parsed.protocol}`);
      }
      const apiVersion = await run('docker', ['version', '--format', '{{.Server.APIVersion}}']);
      return {
        socketPath: decodeURIComponent(parsed.pathname),
        apiVersion,
      };
    })();
  }
  return dockerEndpointPromise;
}

function requestJson(socketPath, requestPath) {
  return new Promise((resolve, reject) => {
    const request = http.request({
      socketPath,
      path: requestPath,
      method: 'GET',
    }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        body += chunk;
      });
      response.on('end', () => {
        if (response.statusCode !== 200) {
          reject(new Error(`Docker Engine API ${requestPath} returned ${response.statusCode}: ${body}`));
          return;
        }
        try {
          resolve(JSON.parse(body));
        } catch (error) {
          reject(new Error(`Docker Engine API returned invalid JSON: ${error.message}`));
        }
      });
    });
    request.setTimeout(10000, () => request.destroy(new Error('Docker Engine API timed out')));
    request.on('error', reject);
    request.end();
  });
}

export async function inspectContainer(name) {
  const raw = await run('docker', ['inspect', name]);
  const entries = JSON.parse(raw);
  if (entries.length !== 1) {
    throw new Error(`Expected one Docker container for ${name}, found ${entries.length}.`);
  }
  const container = entries[0];
  const nanoCpus = Number(container.HostConfig.NanoCpus || 0);
  const quota = Number(container.HostConfig.CpuQuota || 0);
  const period = Number(container.HostConfig.CpuPeriod || 0);
  const cpuCores = nanoCpus > 0
    ? nanoCpus / 1_000_000_000
    : (quota > 0 && period > 0 ? quota / period : null);
  return {
    name,
    id: container.Id,
    image_id: container.Image,
    image_reference: container.Config.Image,
    running: container.State.Running,
    status: container.State.Status,
    exit_code: container.State.ExitCode,
    oom_killed: container.State.OOMKilled,
    compose_project: container.Config.Labels?.['com.docker.compose.project'] ?? null,
    compose_service: container.Config.Labels?.['com.docker.compose.service'] ?? null,
    cpu_limit_cores: cpuCores,
    memory_limit_bytes: Number(container.HostConfig.Memory || 0),
  };
}

export function assertContainerLimits(snapshot, expected, label) {
  if (
    snapshot.cpu_limit_cores !== expected.cpu_cores
    || snapshot.memory_limit_bytes !== expected.memory_bytes
  ) {
    throw new Error(
      `${label} effective resource limits mismatch: `
        + `${snapshot.cpu_limit_cores} CPU / ${snapshot.memory_limit_bytes} bytes; expected `
        + `${expected.cpu_cores} CPU / ${expected.memory_bytes} bytes.`,
    );
  }
}

export async function readCumulativeCpu(containerId) {
  const { socketPath, apiVersion } = await dockerEndpoint();
  const encodedId = encodeURIComponent(containerId);
  const stats = await requestJson(
    socketPath,
    `/v${apiVersion}/containers/${encodedId}/stats?stream=false`,
  );
  const cpuUsageNs = Number(stats.cpu_stats?.cpu_usage?.total_usage);
  if (!Number.isSafeInteger(cpuUsageNs) || cpuUsageNs < 0) {
    throw new Error(`Container ${containerId} returned no cumulative CPU usage counter.`);
  }
  return {
    counter_ns: cpuUsageNs,
    read_at_utc: new Date().toISOString(),
    online_cpus: Number(stats.cpu_stats?.online_cpus || 0) || null,
    api_version: apiVersion,
  };
}

export async function collectContainerCounters({ allowStopped = false } = {}) {
  const [backend, postgres] = await Promise.all([
    inspectContainer(BACKEND_CONTAINER_NAME),
    inspectContainer(DB_CONTAINER_NAME),
  ]);
  if (backend.compose_project !== PROJECT_NAME || postgres.compose_project !== PROJECT_NAME) {
    throw new Error('Measured backend and database must both belong to the experiment Compose project.');
  }
  if (!allowStopped && (!backend.running || !postgres.running)) {
    throw new Error('Cannot sample CPU counters while the backend or database is stopped.');
  }
  const [backendCpu, postgresCpu] = await Promise.all([
    readCumulativeCpu(backend.id),
    readCumulativeCpu(postgres.id),
  ]);
  return {
    backend: { ...backend, cpu: backendCpu },
    postgres: { ...postgres, cpu: postgresCpu },
  };
}

export async function readRuntimeVersions() {
  const [docker, compose, k6, java, postgres] = await Promise.all([
    run('docker', ['version', '--format', '{{.Client.Version}}|{{.Server.Version}}|{{.Server.APIVersion}}']),
    run('docker', ['compose', 'version', '--short']),
    run('k6', ['version']),
    captureBoth('docker', ['exec', BACKEND_CONTAINER_NAME, 'java', '-version'])
      .catch(() => 'not available'),
    run('docker', ['exec', DB_CONTAINER_NAME, 'postgres', '--version'])
      .catch(() => 'not running yet'),
  ]);
  const [dockerClient, dockerServer, dockerApi] = docker.split('|');
  return {
    docker_client: dockerClient,
    docker_engine: dockerServer,
    docker_engine_api: dockerApi,
    docker_compose: compose,
    k6: k6.split('\n')[0],
    backend_java: java.trim().replaceAll('\n', ' '),
    postgres: postgres.trim(),
  };
}

function captureBoth(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (chunk) => {
      output += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      output += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve(output);
      } else {
        reject(new Error(`${command} exited with code ${code}`));
      }
    });
  });
}

export async function readHostConfiguration() {
  let model = null;
  let chip = null;
  let physicalMemoryBytes = os.totalmem();
  try {
    const profile = JSON.parse(await run('system_profiler', ['SPHardwareDataType', '-json']));
    const hardware = profile.SPHardwareDataType?.[0] ?? {};
    model = hardware.machine_model ?? hardware.model_name ?? null;
    chip = hardware.chip_type ?? hardware.cpu_type ?? null;
    const memory = String(hardware.physical_memory ?? '');
    const match = memory.match(/(\d+)\s*GB/i);
    if (match) {
      physicalMemoryBytes = Number(match[1]) * 1024 ** 3;
    }
  } catch {
    // Keep the portable Node values; calibration will fail the approved-environment check.
  }
  return {
    platform: process.platform,
    architecture: process.arch,
    model,
    chip,
    logical_cpu_cores: os.cpus().length,
    physical_memory_bytes: physicalMemoryBytes,
  };
}

export async function readDockerDesktopResources() {
  const raw = await run('docker', ['info', '--format', '{{.NCPU}}|{{.MemTotal}}|{{.ServerVersion}}']);
  const [cpuCount, memoryBytes, serverVersion] = raw.split('|');
  return {
    cpu_cores: Number(cpuCount),
    memory_bytes: Number(memoryBytes),
    docker_engine: serverVersion,
  };
}
