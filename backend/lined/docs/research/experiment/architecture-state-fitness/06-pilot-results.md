# 06 — S0 Pilot Results and Frozen Metric-Change Thresholds

Status: five valid S0 pilot slots completed at the frozen 1 RPS workload; thresholds frozen on 2026-12-05. Main measurements remain unstarted.

## Protocol and observations

A2 approved 1 aggregate RPS under its revised workload-selection criteria. The original calibration and A1 outcomes remain unchanged and still record no passing candidate. Each pilot slot used 120 seconds of warmup followed by 300 seconds measured, at a 50/50 split between conflicts and free-slots: 150 scheduled requests per endpoint, 300 total.

| Run ID | Measured window UTC | x1 conflicts P95 ms | x2 free-slots P95 ms | x3 CPU ms/success | x4 failures % | Success / attempts | x5 |
|---|---|---:|---:|---:|---:|---:|---:|
| pilot-S0-01-attempt-1 | 14:59:21.186–15:04:24.366 | 136.165050 | 1284.241250 | 1116.699870 | 0.000000 | 300/300 | 16 |
| pilot-S0-02-attempt-1 | 15:06:42.118–15:11:46.865 | 220.551250 | 1921.928000 | 1252.781417 | 0.000000 | 300/300 | 16 |
| pilot-S0-03-attempt-1 | 15:14:07.956–15:19:12.486 | 703.301050 | 3996.688750 | 1355.889571 | 4.333333 | 287/300 | 16 |
| pilot-S0-04-attempt-1 | 15:21:34.023–15:26:37.715 | 101.423800 | 1326.316100 | 1256.276550 | 0.000000 | 300/300 | 16 |
| pilot-S0-05-attempt-1 | 15:28:55.942–15:34:00.489 | 85.775250 | 1270.869400 | 1202.258030 | 0.000000 | 300/300 | 16 |

All slots completed 300 iterations with zero dropped iterations. Slot 3 had 13 free-slot request timeouts (k6 network error 1050 and response-structure failures); the other 137 free-slot requests and all 150 conflicts requests succeeded. There were no auth or fixture failures. Task04 classified this as a valid measured architecture outcome. It remains in the sample, with no retry.

## Frozen thresholds

Each dynamic epsilon is the observed maximum minus minimum over the five selected pilot runs. The deterministic x5 epsilon is zero.

| Metric | Unit | Minimum | Maximum | Epsilon |
|---|---|---:|---:|---:|
| x1 | ms | 85.775250 | 703.301050 | 617.525800 |
| x2 | ms | 1270.869400 | 3996.688750 | 2725.819350 |
| x3 | CPU ms/request | 1116.699870 | 1355.889571 | 239.189701 |
| x4 | % | 0.000000 | 4.333333 | 4.333333 |
| x5 | complexity | deterministic | deterministic | 0 |

Full precision is retained by the Task04 report and frozen JSON. x5 was 16 in each source state; the artifact records it as deterministic, with no pilot range values.

## Provenance and validation

- S0 source commit bd5b81a58b2203a06877208dd8a51326b707845e; image lined-architecture-state:s0-bd5b81a, ID sha256:db1f4114f60241ab1bbfdcb3a99ca1b8813943a7b9863d1bc1a112aeecc8a2c2.
- Fixture checksum d2a0ff52936d7fd4189cce62968926fc; request-sequence SHA-256 9387f5a05f3cef111d763ea32c63324e39ce52576da3e1329538e8b67541cd3b.
- A2 result SHA-256 d4d85c66b0335959ed634ea5ff10e599ce09a350adb83a4da2ae306d643d6c31; frozen calibration config hash be10a89b9ca3715d4413d768cde93c0b5c16013cf1336785535ab2a0005d3b0d.
- All pilot manifests matched current Task03 config hash 6e8f9c8fc06a70d15d11f9372fa0ece6b9f8ebb3a212de6cfbe86a9a024f9b3c.
- Task04 generated 2026-12-05T15:34:25.210Z, SHA-256 e913ac6429002f84759bf35e84fbe56eff17bc8a7eedbfb79b71634e32d9de73. Selected pilot evidence SHA-256 448bce503d45022374b00c08178d823d94ba247ede9f99dce52d48ebe03a4dc5.
- Threshold freeze time 2026-12-05T15:34:44.326Z. [pilot-thresholds.json](pilot-thresholds.json), schema task05-pilot-thresholds-v1, SHA-256 f97af143c3a226b4ee0ace851d4edeb5512d0887fc97f645423d53887218b858. Artifact bytes were copied unchanged from the freezer output and checked for credential or personal-data markers.
- Collector read 16 records (5 original calibration, 6 A1, 5 pilot), all evidence-valid; pilot was 5/5 valid/comparable with no missing, unqualified, ambiguous, invalid, or retried slots. No main records were present.
- Host: macOS arm64, MacBookPro18,1 / Apple M1 Pro, 10 logical cores, 16 GiB RAM. Docker Desktop 29.10.1 had 10 CPUs and 8,214,786,048 bytes; backend and PostgreSQL each had 2 CPUs and 3 GiB. Recorded tools: Compose 5.8.1, k6 2.0.0, Temurin Java 21.0.13.1, PostgreSQL 16.16.
- Frozen A2 verification and fixture validation passed. The requested Node harness suite passed: 91 tests, 0 failures, Node v24.22.1. Task04 validated manifests, raw k6 evidence, counters, CPU windows, workload, fixture, image/container identity, current config, and calibration provenance. Static x5 was 16 for S0–S3.

The first invocation stopped at preflight because the worktree lacked its local ignored test credential file; no slot started. The existing local ignored credential artifact was restored and verified ignored before the successful run. No credential was added to tracked files or the frozen artifact.

## Reproduction and limits

From backend/lined/load-tests/architecture-state-fitness, using the same frozen A2 and Task03 evidence:

~~~bash
node scripts/reevaluate-calibration-a2.mjs --verify-frozen --output-dir output
node scripts/validate.mjs
node scripts/experiment.mjs repeated --phase pilot
node scripts/metrics.mjs collect --artifacts-dir /path/to/task03/output --output-dir /path/to/new-task04-output
node scripts/fitness.mjs freeze-pilot --metrics-file /path/to/new-task04-output/metrics-collection.json --output-file /path/to/pilot-thresholds.json
node --test scripts/lib/*.test.mjs
~~~

Raw Task03 evidence remains in the stable ignored output directory. The threshold artifact and this report must be committed before any main run. Five observations provide descriptive ranges, not statistical significance or generalizability. Slot 3's timeouts materially affect x2 and x4. Container memory samples and SQL busy-retrieval query counts remain unavailable. No main workload, fitness evaluation, architecture comparison, or empirical superiority claim is included.
