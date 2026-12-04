-- Safely resets the isolated architecture-state-fitness experiment dataset.
--
-- Refuses to run unless the connected database is actually
-- `architecture_state_fitness` (the dedicated experiment database created by
-- docker-compose.yml in this directory), so this can never be pointed at a
-- shared, development, staging or production database by accident.
--
-- TRUNCATE ... CASCADE on `users` removes every fixture-generated row
-- transitively (lobbies, lobby_members, events, billing_accounts,
-- billing_subscriptions, tasks, notifications, auth sessions, user_roles,
-- etc.) while leaving the Flyway-seeded reference data (roles, billing_plans,
-- billing_prices, feature_flags) untouched, ready for an immediate
-- regeneration.
--
-- Callers (scripts/reset.mjs) additionally verify, at the Docker level, that
-- the container being targeted actually carries this experiment's own
-- `com.docker.compose.project` label before this file is ever copied in or
-- run, so a stale or reused container name can never cause a destructive
-- reset to land on the wrong container.
--
-- RESTART IDENTITY is required: the generator assumes fresh IDENTITY columns
-- starting at 1 (user id 1..10000, lobby id 1..1000, ...) for its deterministic
-- partitioning formulas. Without it, a second generation after a reset would
-- continue from the previous run's high-water mark and every owner_id/lobby_id
-- formula in sql/10-generate.sql would point at nonexistent rows.

\set ON_ERROR_STOP on

DO $$
BEGIN
  IF current_database() <> 'architecture_state_fitness' THEN
    RAISE EXCEPTION
      'Refusing to reset: connected to database %, expected architecture_state_fitness. '
      'This script only ever targets the dedicated experiment database.',
      current_database();
  END IF;
END
$$;

TRUNCATE TABLE users RESTART IDENTITY CASCADE;
