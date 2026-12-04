-- Canonical logical-data checksum for the architecture-state-fitness fixture.
--
-- The checksum combines one md5 digest per table (in this fixed order: users,
-- lobbies, lobby_members, events), each computed from a fixed, documented set
-- of canonical columns concatenated in id order. Columns that are not part of
-- the dataset's logical identity (version, created_at/updated_at, the legacy
-- `shared` boolean mirror, `timezone`, `location`, `title`) are intentionally
-- excluded so the checksum compares logical content, not incidental metadata.
--
-- Canonical columns, in order:
--   users:         id, username, email
--   lobbies:       id, name, lobby_type, owner_id
--   lobby_members: lobby_id, user_id
--   events:        id, lobby_id, owner_id, visibility,
--                  extract(epoch from start_at)::bigint,
--                  extract(epoch from end_at)::bigint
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
  md5(coalesce((SELECT blob FROM event_lines), ''))
) AS canonical_checksum;
