# 01 — Controlled architecture states

Status: approved experimental design; Task 01 implementation is committed on
`experiment/architecture-state-snapshots` and pending PR review.

## Objective and scope

Create four source-code snapshots of the same scheduling system to evaluate how architecture-significant changes affect its quality characteristics under fixed operating conditions. This is an experiment for the architecture-state evaluation paper, not the existing adaptive runtime fitness experiment. The five specifications in this directory are the complete implementation scope.

Use `experiment/architecture-state-fitness` as the integration branch. Create one implementation PR per specification, targeting that branch, not `main`. Record the actual source commit of each tested state and build a distinct backend image from it. The documentation baseline is `d396180565a85cf1e01fa518c4457ef91122195e`; record the actual S0 source SHA before implementation. Task 01 implementation provenance, image identifiers, and reproduction commands are in the [state manifest](state-manifest.md).

## Controlled sequence

| State | Conflict detection | Busy-interval retrieval for free slots | Transition |
|---|---|---|---|
| S0 | Existing active-interval sweep | Existing group query | Reference state |
| S1 | Pairwise comparison of all relevant events | Group query | Replace conflict detection algorithm |
| S2 | Pairwise comparison | Separate query per group member | Replace busy-interval access strategy |
| S3 | Active-interval sweep | Separate query per group member | Restore the original conflict algorithm |

Only one factor changes at each transition. These are four combinations of two controlled design choices, not four independent products. Do not deliberately add delays, artificial errors, unrelated refactoring, database indexes, caching, or different deployment resources to manufacture outcomes. The direction and magnitude of actual metric changes remain empirical questions. In particular, the sweep can itself exhibit quadratic behavior with heavy overlap.

### Change A: conflict detection

- Target `src/main/java/io/backend/lined/event/service/EventConflictAnalyzer.java` (all source paths are relative to `backend/lined/`).
- Preserve current filtering, ordering, interval semantics, conflict-pair construction, caller/lobby membership checks, visibility and private-event redaction.
- For S1 and S2, compare each earlier event with each later one once (outer index j, inner i < j); reuse the existing overlap and conflict-construction logic. Keep the output contract and ordering equivalent to S0.
- For S3, restore the S0 sweep implementation, not an unrelated optimization. The prior optimization commit `a2609e34f887a9ae0a701e383eec642792c855fb` is useful background, not a commit to revert wholesale.

### Change B: free-slot retrieval

- Target `src/main/java/io/backend/lined/event/service/EventServiceImpl.java`, specifically `findFreeSlots` and its busy-event retrieval. Preserve the existing `FreeSlotCalculator` and repository semantics.
- S0/S1 call `findBusyForMemberIds` for the complete member-ID set, including the owner.
- S2/S3 issue one call to the same repository method per distinct member ID, using a singleton set. Combine results, deduplicate by event ID, sort consistently with the reference implementation, and pass the equivalent intervals to the unchanged calculator.
- Keep schema, indexes, transactions, data, endpoints, security, and response semantics unchanged. Verify the busy-retrieval query count changes from one to M (M is the number of distinct member IDs); do not confuse this diagnostic with the total HTTP-request SQL count.

## Implementation and verification

1. Pin S0 and create the successive S1, S2 and S3 source commits; record a state-to-commit/image mapping in the experiment manifest. Preserve access to each immutable snapshot. If harness code changes later, apply the same harness version externally to all images.
2. Use actual source snapshots, not a runtime switch that leaves both implementations in the analyzed classes. Static complexity must describe code present in each state.
3. For all states, run the relevant existing tests: `EventConflictAnalyzerTest`, `EventServiceImplConflictTest`, `EventServiceImplTest`, `FreeSlotCalculatorTest`, `EventRepositoryTest`, and `EventControllerTest`. Add focused equivalence tests as needed. Compare responses for empty data, adjacent/overlapping/nested intervals, equal start times, shared and private events, nonmembers, owner-only groups, and events shared by multiple members.
4. Verify no changes to unrelated product features. Update feature docs only if implementation actually changes the relevant documented behavior. Preserve existing security boundaries and tests.

## Acceptance criteria

- Four reproducible source SHAs and backend image identifiers, with a clear single-factor diff between successive architecture snapshots.
- A common functional test suite passes for each snapshot; observable behavior, authorization and privacy are equivalent.
- SQL diagnostic verifies the intended group-versus-per-member access strategy under identical fixtures.
- No runtime branch flag, artificial slowdown, new architecture style, or change to `main`.

## Handoff

Tasks [02](02-test-data-generator.md) and 01 may be prepared independently. Tasks [03](03-k6-load-scenarios.md) and [04](04-metrics-collection.md) use the state manifest. Task [05](05-fitness-evaluation.md) evaluates measured data only. Use the experiment branch and its task specifications rather than changing the existing adaptive/Pareto protocol.
