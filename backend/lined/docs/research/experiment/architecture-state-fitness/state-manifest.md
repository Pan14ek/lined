# Task 01 — Architecture state manifest

This manifest records the source snapshots and locally built backend image identifiers for Task 01. It contains provenance and verification evidence only; no performance measurements or fitness scores were produced.

## Branches and baseline

- Integration/base branch: `experiment/architecture-state-fitness`
- Implementation branch: `experiment/architecture-state-snapshots`
- Actual S0 source SHA before implementation: `ce0030b20949a78326eca1a198136ee2d90a911a` (the base branch tip; the specification documentation baseline is its parent, `d396180565a85cf1e01fa518c4457ef91122195e`).
- The S0 snapshot commit below adds only shared characterization tests; the production source remains unchanged from the actual S0 source SHA.

## State-to-commit and image mapping

| State | Conflict detection | Busy-event retrieval | Source commit | Local image tag | Local image ID |
|---|---|---|---|---|---|
| S0 | Active-interval sweep | One group query | `bd5b81a58b2203a06877208dd8a51326b707845e` | `lined-architecture-state:s0-bd5b81a` | `sha256:92370858507548e3c4801e90b9cdbfb8e02e282c536c9d69be53da7f71a4b6a9` |
| S1 | Pairwise comparison | One group query | `8c98e9304820724fb76d2a995116aad1eae5ef70` | `lined-architecture-state:s1-8c98e93` | `sha256:582fb44fc408a32b3885d4a7ee54a646f64139203dc62a071b587e363c9c3c1a` |
| S2 | Pairwise comparison | One query per distinct member ID | `cdb94011ececc0aa27c2bb971d054237a5e7423a` | `lined-architecture-state:s2-cdb9401` | `sha256:8fd1fe502d1363af349090a8084dc816394546948a503ef589aa1ef8f4a4ca77` |
| S3 | Active-interval sweep | One query per distinct member ID | `680e7c149166a70700421433c45531c53d2f7563` | `lined-architecture-state:s3-680e7c1` | `sha256:ba33cdea923a9ade47a7b06c0a73decb99cef51d1afbfff438af4299e1723681` |

The state commits are retained in branch history. Each successive transition changes one production file: S0→S1 changes `EventConflictAnalyzer.java`; S1→S2 changes `EventServiceImpl.java`; S2→S3 restores the S0 analyzer implementation. The transition commits do not change API, authorization, privacy, persistence, schema, indexes, or deployment configuration.

## Functional-equivalence evidence

The same focused unit suite passed at each state: `EventConflictAnalyzerTest`, `EventServiceImplConflictTest`, `EventServiceImplTest`, `FreeSlotCalculatorTest`, `EventRepositoryTest`, and `EventControllerTest`. Coverage includes empty/adjacent/overlapping/nested/equal-start intervals, private-event redaction, nonmembers, owner-only groups, private events owned by different members, and a shared event returned for multiple members.

`EventServiceImplTest.findFreeSlots_combinesMemberEventsAndDeduplicatesSharedEvents` checks that the unchanged calculator receives the same unique events in start-time order. Set `LINED_EXPECTED_BUSY_QUERY_COUNT=1` for S0/S1 and `=2` for S2/S3 when running this two-member fixture. The diagnostic counts calls to `findBusyForMemberIds`, each of which executes the busy-event select; it does not count all SQL made by an HTTP request.

The same seven PostgreSQL-backed API/privacy integration tests passed at every state: five in `EventApiIT` and two in `PrivateObjectAuthorizationIT`. The tests verify shared-event visibility, rejected nonmember writes, and private-event access behavior.

On S3, the full `./gradlew check jacocoTestReport` completed successfully, including unit tests, Checkstyle, PMD, CPD, and SpotBugs tasks.

## Reproducing a state

Use JDK 21. From a clone of this repository, fetch the implementation branch and detach at one of the source commits in the table:

```bash
git fetch origin experiment/architecture-state-snapshots
git switch --detach <source-commit>
cd backend/lined
```

Run the common focused unit suite (use the query-count value for the selected state):

```bash
LINED_EXPECTED_BUSY_QUERY_COUNT=<1-or-2> ./gradlew test \
  --tests io.backend.lined.event.service.EventConflictAnalyzerTest \
  --tests io.backend.lined.event.service.EventServiceImplConflictTest \
  --tests io.backend.lined.event.service.EventServiceImplTest \
  --tests io.backend.lined.event.service.FreeSlotCalculatorTest \
  --tests io.backend.lined.event.domain.EventRepositoryTest \
  --tests io.backend.lined.event.api.EventControllerTest
```

Run the relevant API/privacy integration suite with Docker available:

```bash
./gradlew integrationTest \
  --tests io.backend.lined.integration.event.EventApiIT \
  --tests io.backend.lined.integration.security.PrivateObjectAuthorizationIT
```

To build the state image, run from the repository root after selecting the source commit:

```bash
docker build -t lined-architecture-state:<state>-<short-commit> backend/lined
docker image inspect --format '{{.Id}}' lined-architecture-state:<state>-<short-commit>
```

The image IDs above identify local builds and were not pushed to a registry. Rebuild them from the immutable commits using the commands above.

## Scope and limitations

Tasks 02–05 remain unimplemented. No fixture generator, load scenario, metric collector, metric result, or fitness evaluation is included. The image identifiers are local Docker image IDs; the Git commits are the persistent and remotely accessible snapshots after this branch is pushed.
