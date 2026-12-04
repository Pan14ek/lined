# Documentation Context

Use this table to locate the canonical home for backend documentation. The
root [README](README.md) is the entrypoint; folders below own the detailed
documents for their domain.

| Domain | Description | Folder path |
|---|---|---|
| Foundation | Backend-wide architecture, database migration ownership, API contract, and testing conventions. | `docs/foundation/` |
| Engineering quality | Backend-owned reuse, refactoring, Spring patterns, Guardian, and quality-gate guidance; shared GoF and registry guidance lives at the monorepo root. | `docs/engineering/` and `../../../docs/engineering/` |
| Governance | Contribution workflow and durable research-knowledge guidance. | `docs/governance/` |
| Product authentication | Login, password reset, JWT/session security design, and SDD implementation tasks. | `docs/product/authentication/` |
| Product users | Account profile, registration, and identity-record behavior. | `docs/product/users/` |
| Product lobbies | Shared-space membership, lifecycle, and access behavior. | `docs/product/lobbies/` |
| Product lobby invitations | Consent-based lobby membership invitation behavior. | `docs/product/lobby-invitations/` |
| Product tasks | Shared and private task behavior, persistence, and access policy. | `docs/product/tasks/` |
| Product calendar | Event scheduling, conflicts, free slots, and ICS exchange. | `docs/product/calendar/` |
| Product notifications | Inbox, delivery preferences, and scheduled reminder behavior. | `docs/product/notifications/` |
| Product roles | Built-in role catalog and user-role assignment behavior. | `docs/product/roles/` |
| Product billing | Billing behavior, design, roadmap, historical checkout proposal, and implementation task specifications. | `docs/product/billing/` |
| Product feature flags | Capability-management design and related backend tasks. | `docs/product/feature-flags/` |
| Product privacy | Cross-feature private event/task policy, design, and task specifications. | `docs/product/privacy/` |
| Product calendar proposals | Calendar proposals that are not part of the implemented API contract. | `docs/product/calendar/proposals/` |
| Product dashboard proposals | Dashboard API proposals that are not part of the implemented API contract. | `docs/product/dashboard/proposals/` |
| Product event proposals | Event API proposals that are not part of the implemented API contract. | `docs/product/events/proposals/` |
| Product lobby proposals | Lobby proposals that are not part of the implemented API contract. | `docs/product/lobbies/proposals/` |
| Product user proposals | User and authentication API proposals that are not part of the implemented API contract. | `docs/product/users/proposals/` |
| Research experiment | Experiment plan, roadmap, results reporting, and concurrency audits. | `docs/research/experiment/` |
| Architecture-state fitness experiment | Controlled architecture states, deterministic fixtures, k6 workload, five metrics, and fixed-weight evaluation; Task 01 source and image provenance is in the state manifest. | [`docs/research/experiment/architecture-state-fitness/`](research/experiment/experiment-tasks.md#architecture-state-fitness-experiment) |
| Research platform | Container, Kubernetes, workload, telemetry, scenario, SLO, and DynamoDB metrics-store evidence. | `docs/research/platform/` |
| Research fitness | Runtime and adaptive scoring, Pareto analysis, and decision reporting. | `docs/research/fitness/` |
| Research AI | Advisory LLM workflow, guardrails, validation, and agent evaluation. | `docs/research/ai/` |
