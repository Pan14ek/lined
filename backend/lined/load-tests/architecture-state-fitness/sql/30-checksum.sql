-- Canonical logical-data checksum for the architecture-state-fitness fixture.
--
-- The checksum combines one md5 digest per table (in this fixed order: users,
-- lobbies, lobby_members, user_roles, billing_accounts, billing_subscriptions,
-- events), each computed from a fixed, documented set of canonical columns
-- concatenated in id order. Columns that are not part of the dataset's
-- logical identity (version, created_at/updated_at, the legacy `shared`
-- boolean mirror, `timezone`, `location`, `title`, provider ids) are
-- intentionally excluded so the checksum compares logical content, not
-- incidental metadata.
--
-- user_roles, billing_accounts and billing_subscriptions are included
-- (beyond the original users/lobbies/lobby_members/events) because they
-- affect measured API behavior: EntitlementService/EffectivePlanResolver
-- read exactly these rows to decide whether a lobby owner's plan permits the
-- lobby's 10-member size, so a regression that silently dropped or weakened
-- a role grant or subscription would otherwise be invisible to this
-- checksum even though it would break every write path this dataset's
-- entitlement state is meant to keep legitimate.
--
-- Canonical columns, in order:
--   users:                 id, username, email
--   lobbies:               id, name, lobby_type, owner_id
--   lobby_members:         lobby_id, user_id
--   user_roles:            user_id, role name
--   billing_accounts:      id, owner_user_id, type, status
--   billing_subscriptions: id, billing_account_id, plan_code, status,
--                          extract(epoch from current_period_end)::bigint
--   events:                id, lobby_id, owner_id, visibility,
--                          extract(epoch from start_at)::bigint,
--                          extract(epoch from end_at)::bigint
--
-- Output: a single `canonical_checksum` md5 hex string.

\set ON_ERROR_STOP on

WITH user_lines AS (
  SELECT string_agg(id || '|' || username || '|' || email, E'\n' ORDER BY id) AS blob
  FROM users WHERE id BETWEEN 1 AND 10000
),
lobby_lines AS (
  SELECT string_agg(id || '|' || name || '|' || lobby_type || '|' || owner_id, E'\n' ORDER BY id)
    AS blob
  FROM lobbies WHERE id BETWEEN 1 AND 1000
),
member_lines AS (
  SELECT string_agg(lobby_id || '|' || user_id, E'\n' ORDER BY lobby_id, user_id) AS blob
  FROM lobby_members WHERE lobby_id BETWEEN 1 AND 1000
),
role_lines AS (
  SELECT string_agg(ur.user_id || '|' || r.name, E'\n' ORDER BY ur.user_id, r.name) AS blob
  FROM user_roles ur
  JOIN roles r ON r.id = ur.role_id
  WHERE ur.user_id BETWEEN 1 AND 10000
),
billing_account_lines AS (
  SELECT string_agg(
    id || '|' || owner_user_id || '|' || type || '|' || status, E'\n' ORDER BY id) AS blob
  FROM billing_accounts WHERE owner_user_id BETWEEN 1 AND 10000
),
subscription_lines AS (
  SELECT string_agg(
    bs.id || '|' || bs.billing_account_id || '|' || bs.plan_code || '|' || bs.status || '|'
      || extract(epoch FROM bs.current_period_end)::bigint,
    E'\n' ORDER BY bs.id) AS blob
  FROM billing_subscriptions bs
  JOIN billing_accounts ba ON ba.id = bs.billing_account_id
  WHERE ba.owner_user_id BETWEEN 1 AND 10000
),
event_lines AS (
  SELECT string_agg(
    id || '|' || lobby_id || '|' || owner_id || '|' || visibility || '|'
      || extract(epoch FROM start_at)::bigint || '|' || extract(epoch FROM end_at)::bigint,
    E'\n' ORDER BY id) AS blob
  FROM events WHERE owner_id BETWEEN 1 AND 10000
)
SELECT md5(
  md5(coalesce((SELECT blob FROM user_lines), '')) || '|' ||
  md5(coalesce((SELECT blob FROM lobby_lines), '')) || '|' ||
  md5(coalesce((SELECT blob FROM member_lines), '')) || '|' ||
  md5(coalesce((SELECT blob FROM role_lines), '')) || '|' ||
  md5(coalesce((SELECT blob FROM billing_account_lines), '')) || '|' ||
  md5(coalesce((SELECT blob FROM subscription_lines), '')) || '|' ||
  md5(coalesce((SELECT blob FROM event_lines), ''))
) AS canonical_checksum;
