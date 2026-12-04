# 03 — k6 workload, environment and run protocol

Status: approved experimental design; implementation pending.

## Objective

Measure the four architecture snapshots under identical conditions using an open arrival-rate workload. Use the dataset from [02](02-test-data-generator.md), source-state mapping from [01](01-architecture-states.md), and record the five metrics defined in [04](04-metrics-collection.md). Do not modify the pre-existing baseline/runtime scenario experiments.

## Local environment

| Component | Fixed configuration |
|---|---|
| Host | MacBook Pro, Apple M1 Pro, 10 cores (8 performance, 2 efficiency), 16 GB RAM |
| Docker Desktop | 10 vCPU, 8,214,851,584 bytes available RAM (about 7.65 GiB) |
| Backend | One container, 2 vCPU, 3 GiB RAM; Java 21, Spring Boot 3.5.6 |
| Database | One PostgreSQL 16 container, 2 vCPU, 3 GiB RAM |
| Load generator | k6 on the macOS host, not inside the measured containers |

Use a dedicated Compose project/volume, same versions, JVM configuration, database configuration, resource limits and host conditions for all states. Record exact versions, image digests, limits and config hash; verify effective limits instead of assuming Compose applied them. Build/warm containers and establish dataset readiness before measurement. Avoid other resource-intensive work on the host. No Kubernetes, cloud deployment or autoscaling in this experiment.

## Request mix and arrival model

Use two equally weighted GET operations:

- Conflict detection: `GET /api/calendar/conflicts?lobbyId={id}&start={timestamp}&end={timestamp}`.
- Free-slot calculation: `GET /api/lobbies/{id}/free-slots?from={timestamp}&to={timestamp}`.

Use current authenticated Bearer JWTs, valid fixture membership and UTC ISO-8601 timestamps. The legacy requester-ID query/header is not authentication. Obtain access tokens with the existing authentication flow (or an approved local-only fixture provisioning helper that preserves claim validation). Verify validity for the entire run; provision/renew before warmup. Never disable auth or commit tokens.

Create separate k6 `constant-arrival-rate` scenarios, one request per iteration, no think time or login inside measured iterations. Schedule half the aggregate target RPS to each endpoint (for odd totals use a two-second time unit to maintain the 50/50 mix). Use a deterministic workload input sequence and the same fixture groups/members and time range. Request tags distinguish endpoint and phase; do not count warmup in measurement. Check expected status and response shape, and preserve per-endpoint latency and request counts. Allocate sufficient preallocated/max VUs after calibration, without silently increasing target load.

## Calibration on S0 only

Test aggregate rates of 25, 50, 100, 200 and 400 requests/s. Select the highest tested rate R satisfying all of these baseline conditions in the measured window:

- P95 response time for each endpoint <= 1,000 ms.
- Failed request rate <= 1%.
- Mean CPU utilization of each container <= 85% of its allocated CPU capacity.
- No dropped iterations; the host generator actually sustains the arrival schedule.

Use the same two-minute warmup / five-minute measurement scheme. If no rate passes, report the blocker; do not silently alter criteria or dataset. If all pass, 400 is the highest tested passing rate, not proven maximum capacity. Freeze R, workload input sequence, request timeout, VU budget and configuration after calibration. Keep all calibration evidence separately. Do not recalibrate to make a later state pass.

## Repeated runs

- Five independent S0 pilot runs at frozen R, used to set variability thresholds (not part of the main sample).
- Five main runs for each of S0, S1, S2 and S3: twenty main runs.
- Each run: two minutes warmup, then five minutes measured arrivals; align collection boundaries and handle in-flight requests consistently. Use a documented fixed drain policy, retain actual start/end timestamps, exclude warmup and setup traffic, and ensure requests counted for CPU normalization correspond to the same observed window.
- Keep run order, warmup, reset/restart/cache policy and preparation consistent. Where practical use five blocks with one run of each state in a predetermined order, and record order. At minimum budget 175 minutes for 25 pilot/main warmup and measurement windows, plus calibration, setup, drain and build time.

Record offered and achieved RPS, attempts/completions, failures, dropped iterations, VU utilization and generator health. A genuinely overloaded later state must not be discarded to hide degradation. Distinguish service errors and system-induced inability to sustain load from an invalid run caused by expired credentials, broken fixtures, generator failure or missing counters. Keep original evidence and repeat only invalid runs with a recorded reason; report noncomparable states if the fixed workload cannot be delivered. No successful outcomes are assumed.

## Acceptance criteria

- Reusable local k6 command, configuration and run manifest; target and actual arrival rates, 50/50 mix and measured-window boundaries are verifiable.
- Calibration selects and freezes R under the rules above; all pilot/main runs reuse identical data, resources, scenarios and intervals.
- Each valid pilot/main run yields raw tagged request evidence and CPU collection boundaries for [04](04-metrics-collection.md).
- No secrets or user data in git, no changes to the previous research harness, no additional workload factor.

## Background

The open workload fixes arrival intensity independently of the system response time; a closed fixed-VU workload can reduce arrivals as latency rises. See [Schroeder et al., Open Versus Closed: A Cautionary Tale (NSDI 2006)](https://www.usenix.org/legacy/events/nsdi06/tech/full_papers/schroeder/schroeder_html/index.html) and [k6 open/closed models](https://grafana.com/docs/k6/latest/using-k6/scenarios/concepts/open-vs-closed/). RPS is a controlled workload parameter, not a sixth fitness metric.
