-- Deterministic fixture support function.
--
-- fixture_hash is a pure-arithmetic 32-bit integer hash (splitmix-style mixing,
-- no PostgreSQL random()/setseed() involved) mapped into [0, 1). It is used only
-- to vary gap/overlap/duration magnitudes within documented ranges; the dataset
-- shape itself (which users, which lobby, which pair is "overlapping" vs
-- "wide-gap") is fixed arithmetic, not randomized. Avoiding random()/setseed()
-- keeps the generator reproducible across PostgreSQL versions, since the
-- stdlib random() algorithm is not part of PostgreSQL's compatibility contract.
--
-- seed: fixed generator seed (see README.md, FIXTURE_SEED = 424242)
-- a, b: distinguishing coordinates (e.g. user id, pair index)
CREATE OR REPLACE FUNCTION fixture_hash(p_seed bigint, p_a bigint, p_b bigint)
RETURNS double precision
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
  SELECT (
    ((p_seed * 2654435761) # (p_a * 2246822519) # (p_b * 3266489917)) & 2147483647
  )::double precision / 2147483647.0;
$$;
