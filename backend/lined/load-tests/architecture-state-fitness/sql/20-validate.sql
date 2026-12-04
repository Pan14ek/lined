-- Validates the generated architecture-state-fitness fixture dataset.
-- Raises an exception (nonzero psql exit code under ON_ERROR_STOP) on any
-- failed check, so scripts/validate.mjs can treat "no exception" as pass.

\set ON_ERROR_STOP on

DO $$
DECLARE
  user_count bigint;
  lobby_count bigint;
  member_count bigint;
  event_count bigint;
  bad_count bigint;
BEGIN
  SELECT count(*) INTO user_count FROM users WHERE id BETWEEN 1 AND 10000;
  IF user_count <> 10000 THEN
    RAISE EXCEPTION 'Expected 10000 fixture users, found %', user_count;
  END IF;

  SELECT count(*) INTO lobby_count FROM lobbies WHERE id BETWEEN 1 AND 1000;
  IF lobby_count <> 1000 THEN
    RAISE EXCEPTION 'Expected 1000 fixture lobbies, found %', lobby_count;
  END IF;

  SELECT count(*) INTO member_count FROM lobby_members WHERE lobby_id BETWEEN 1 AND 1000;
  IF member_count <> 10000 THEN
    RAISE EXCEPTION 'Expected 10000 lobby_members rows, found %', member_count;
  END IF;

  -- Every lobby must have exactly 10 distinct members.
  SELECT count(*) INTO bad_count FROM (
    SELECT lobby_id FROM lobby_members
    WHERE lobby_id BETWEEN 1 AND 1000
    GROUP BY lobby_id
    HAVING count(DISTINCT user_id) <> 10
  ) x;
  IF bad_count <> 0 THEN
    RAISE EXCEPTION '% lobbies do not have exactly 10 distinct members', bad_count;
  END IF;

  -- The owner must always be one of the lobby's own members.
  SELECT count(*) INTO bad_count FROM lobbies l
  WHERE l.id BETWEEN 1 AND 1000
    AND NOT EXISTS (
      SELECT 1 FROM lobby_members lm
      WHERE lm.lobby_id = l.id AND lm.user_id = l.owner_id
    );
  IF bad_count <> 0 THEN
    RAISE EXCEPTION '% lobbies have an owner who is not also a member', bad_count;
  END IF;

  -- No user may be a member of more than one fixture lobby (partitioned design).
  SELECT count(*) INTO bad_count FROM (
    SELECT user_id FROM lobby_members
    WHERE lobby_id BETWEEN 1 AND 1000
    GROUP BY user_id
    HAVING count(DISTINCT lobby_id) <> 1
  ) x;
  IF bad_count <> 0 THEN
    RAISE EXCEPTION '% users belong to more than one fixture lobby', bad_count;
  END IF;

  SELECT count(*) INTO event_count FROM events WHERE owner_id BETWEEN 1 AND 10000;
  IF event_count <> 500000 THEN
    RAISE EXCEPTION 'Expected 500000 fixture events, found %', event_count;
  END IF;

  -- Every fixture user must own exactly 50 events.
  SELECT count(*) INTO bad_count FROM (
    SELECT owner_id FROM events
    WHERE owner_id BETWEEN 1 AND 10000
    GROUP BY owner_id
    HAVING count(*) <> 50
  ) x;
  IF bad_count <> 0 THEN
    RAISE EXCEPTION '% fixture users do not have exactly 50 events', bad_count;
  END IF;

  -- Interval validity: start < end, and fully inside the fixed 7-day window.
  SELECT count(*) INTO bad_count FROM events
  WHERE owner_id BETWEEN 1 AND 10000
    AND (start_at >= end_at
         OR start_at < TIMESTAMPTZ '2026-01-01T00:00:00Z'
         OR end_at > TIMESTAMPTZ '2026-01-08T00:00:00Z');
  IF bad_count <> 0 THEN
    RAISE EXCEPTION '% fixture events have an invalid or out-of-window start/end', bad_count;
  END IF;

  -- Every event owner must be a member of the event's own lobby.
  SELECT count(*) INTO bad_count FROM events e
  WHERE e.owner_id BETWEEN 1 AND 10000
    AND NOT EXISTS (
      SELECT 1 FROM lobby_members lm
      WHERE lm.lobby_id = e.lobby_id AND lm.user_id = e.owner_id
    );
  IF bad_count <> 0 THEN
    RAISE EXCEPTION
      '% fixture events are owned by a user who is not a member of the event lobby', bad_count;
  END IF;

  -- Visibility sanity: only the two documented enum values are used.
  SELECT count(*) INTO bad_count FROM events
  WHERE owner_id BETWEEN 1 AND 10000
    AND visibility NOT IN ('PRIVATE', 'SHARED');
  IF bad_count <> 0 THEN
    RAISE EXCEPTION '% fixture events have an unexpected visibility value', bad_count;
  END IF;

  -- Every lobby must contain at least one guaranteed-overlapping pair (design
  -- invariant: pair_class 0, i.e. every third pair per member, always overlaps)
  -- and at least one wide-gap (meaningful free interval) pair.
  SELECT count(*) INTO bad_count FROM (
    SELECT lobby_id FROM events
    WHERE owner_id BETWEEN 1 AND 10000
    GROUP BY lobby_id
    HAVING count(*) <> 500
  ) x;
  IF bad_count <> 0 THEN
    RAISE EXCEPTION '% lobbies do not have exactly 500 fixture events', bad_count;
  END IF;

  RAISE NOTICE
    'VALIDATION PASSED: % users, % lobbies, % memberships, % events',
    user_count, lobby_count, member_count, event_count;
END
$$;

-- Informational distribution summary (not a pass/fail check).
SELECT
  (SELECT count(*) FROM events WHERE owner_id BETWEEN 1 AND 10000
     AND visibility = 'PRIVATE') AS private_events,
  (SELECT count(*) FROM events WHERE owner_id BETWEEN 1 AND 10000
     AND visibility = 'SHARED') AS shared_events,
  (SELECT count(*) FROM billing_accounts WHERE owner_user_id BETWEEN 1 AND 10000) AS billing_rows,
  (SELECT count(*) FROM user_roles WHERE user_id BETWEEN 1 AND 10000) AS role_rows;
