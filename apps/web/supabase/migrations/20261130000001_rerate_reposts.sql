-- ════════════════════════════════════════════════════════════════════════════
-- Re-rating an album posts it again.  2026-11-30
-- Apply BEFORE the web deploy that selects `ratings.reposted_at`
-- (lib/feed/service.ts) -- PostgREST fails the whole feed query on an unknown
-- column, which would blank the Home feed on web and iOS until this lands.
-- ════════════════════════════════════════════════════════════════════════════
--
-- A feed post IS a `ratings` row (post key 'rating:<ratings.id>'), placed by
-- `ratings.created_at`. Re-rating is an upsert on (user_id, release_group_id):
-- it UPDATEs the same row's score and leaves created_at alone, so the post
-- stayed wherever it was first made, usually far down the feed. A first rating
-- INSERTs a row with created_at = now(), which is why only first ratings showed.
--
-- Fix: a nullable `reposted_at`, set by the existing BEFORE UPDATE trigger when
-- the score actually changes, and the feed orders/pages by
-- coalesce(reposted_at, created_at).
--
-- Why not just bump created_at: it means "first rated" elsewhere -- founding
-- invites count ratings with created_at >= locked_in_at and distinct rating days
-- (20260902000000), so a bump would let re-rating old albums earn invites, and
-- the original rating date would be lost. Why not `updated_at`: bot ratings are
-- inserted with a backdated created_at and updated_at = insert time
-- (scripts/generate-bot-ratings.ts), so ordering by it would move every bot
-- rating to its batch's insert time.
--
-- Behaviour:
--   * Same score again        -> nothing (score not DISTINCT, trigger no-op).
--   * Review-text-only edits  -> nothing (score unchanged).
--   * Score cleared (null)    -> no repost.
--   * Any real score change   -> the SAME post moves to the top with a fresh
--     time. It is not a new row: likes and comments stay attached (ratings is
--     unique per user+album and those tables FK ratings.id). Rapid re-rates just
--     keep moving that one post, so there is never more than one per album.
--   * Follower notifications are NOT sent for re-rates (trg_notify_subscribers_
--     rating stays AFTER INSERT) -- deliberately conservative, a drag-rate
--     adjustment shouldn't push followers.
--   * A caller that writes created_at or reposted_at itself (maintenance
--     scripts restoring rows, e.g. scripts/relink-ratings.ts) is left alone.
--
-- Existing rows keep reposted_at = NULL, so the feed order is unchanged until
-- someone re-rates. ADD COLUMN without a default is metadata-only (no rewrite,
-- no UPDATE, so no per-row taste-profile trigger storm).
--
-- Idempotent: safe to re-run on either machine.
-- ════════════════════════════════════════════════════════════════════════════

BEGIN;

ALTER TABLE ratings ADD COLUMN IF NOT EXISTS reposted_at timestamptz;

-- Feed order index, replacing ratings_feed_order (created_at DESC, id) for the
-- feed's purposes. The old index is left in place: other queries order ratings
-- by created_at.
DROP INDEX IF EXISTS ratings_feed_post_order;
CREATE INDEX ratings_feed_post_order ON ratings ((coalesce(reposted_at, created_at)) DESC, id);

-- Re-assert 20260724000000's policy. Without it the trigger's history insert is
-- denied under RLS and the whole re-rate UPDATE fails -- that migration's
-- applied status was never confirmed, and a re-rate has to succeed before it
-- can repost.
DROP POLICY IF EXISTS "rating_history_insert" ON rating_history;
CREATE POLICY "rating_history_insert" ON rating_history
  FOR INSERT
  WITH CHECK ((SELECT auth.uid()) = user_id);

-- Same function as 20260624000001 plus the reposted_at stamp.
CREATE OR REPLACE FUNCTION record_rating_change()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.score IS DISTINCT FROM NEW.score THEN
    INSERT INTO rating_history (user_id, release_group_id, score)
    VALUES (NEW.user_id, NEW.release_group_id, NEW.score);
    NEW.updated_at = now();
    IF NEW.score IS NOT NULL
       AND NEW.created_at IS NOT DISTINCT FROM OLD.created_at
       AND NEW.reposted_at IS NOT DISTINCT FROM OLD.reposted_at THEN
      NEW.reposted_at = now();
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS ratings_history_trigger ON ratings;
CREATE TRIGGER ratings_history_trigger
BEFORE UPDATE ON ratings
FOR EACH ROW EXECUTE FUNCTION record_rating_change();

-- 20260928000002's get_home_feed_candidates with the rating CTEs keyed on the
-- post time instead of created_at. Signature and return type are unchanged
-- (the returned created_at is now the post time, which is what the following
-- tab's cursor pages on). Mix shares are untouched.
CREATE OR REPLACE FUNCTION get_home_feed_candidates(
  p_tab text DEFAULT 'explore', p_artists uuid[] DEFAULT '{}',
  p_genres text[] DEFAULT '{}', p_before timestamptz DEFAULT now(),
  p_before_key text DEFAULT NULL, p_limit integer DEFAULT 40
) RETURNS TABLE(kind text, id uuid, created_at timestamptz)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public AS $$
WITH recent AS MATERIALIZED (
  SELECT r.id, r.user_id, coalesce(r.reposted_at, r.created_at) AS created_at, r.review_text,
    rg.primary_artist_id, rg.genres
  FROM ratings r JOIN profiles p ON p.id = r.user_id
  JOIN release_groups rg ON rg.id = r.release_group_id
  WHERE coalesce(r.reposted_at, r.created_at) <= p_before AND p.deactivated_at IS NULL
    AND (p_tab = 'following' OR (p.is_bot = false AND p.profile_visibility = 'Public'
      AND r.user_id IS DISTINCT FROM auth.uid()))
    AND (p_tab <> 'following' OR EXISTS (SELECT 1 FROM follows f
      WHERE f.follower_id = auth.uid() AND f.following_id = r.user_id))
    AND (p_before_key IS NULL OR coalesce(r.reposted_at, r.created_at) < p_before
      OR (coalesce(r.reposted_at, r.created_at) = p_before AND 'rating:' || r.id::text > p_before_key))
  ORDER BY coalesce(r.reposted_at, r.created_at) DESC, r.id LIMIT 600
), reviewed AS MATERIALIZED (
  SELECT r.id, r.user_id, coalesce(r.reposted_at, r.created_at) AS created_at, r.review_text,
    rg.primary_artist_id, rg.genres
  FROM ratings r JOIN profiles p ON p.id = r.user_id
  JOIN release_groups rg ON rg.id = r.release_group_id
  WHERE p_tab = 'explore' AND coalesce(r.reposted_at, r.created_at) <= p_before
    AND p.is_bot = false AND p.profile_visibility = 'Public' AND p.deactivated_at IS NULL
    AND r.user_id IS DISTINCT FROM auth.uid() AND length(trim(r.review_text)) > 0
  ORDER BY coalesce(r.reposted_at, r.created_at) DESC, r.id LIMIT 300
), personal AS MATERIALIZED (
  SELECT r.id, r.user_id, coalesce(r.reposted_at, r.created_at) AS created_at, r.review_text,
    rg.primary_artist_id, rg.genres
  FROM ratings r JOIN profiles p ON p.id = r.user_id
  JOIN release_groups rg ON rg.id = r.release_group_id
  WHERE p_tab = 'explore' AND auth.uid() IS NOT NULL AND coalesce(r.reposted_at, r.created_at) <= p_before
    AND p.is_bot = false AND p.profile_visibility = 'Public' AND p.deactivated_at IS NULL
    AND r.user_id <> auth.uid()
    AND (rg.primary_artist_id = ANY(p_artists) OR rg.genres && p_genres
      OR EXISTS (SELECT 1 FROM follows f WHERE f.follower_id = auth.uid() AND f.following_id = r.user_id))
  ORDER BY coalesce(r.reposted_at, r.created_at) DESC, r.id LIMIT 300
), rating_pool AS (
  SELECT *, row_number() OVER (PARTITION BY user_id ORDER BY created_at DESC, id) AS author_position
  FROM (SELECT * FROM recent UNION SELECT * FROM reviewed UNION SELECT * FROM personal) r
), shares AS (
  SELECT s.id, s.created_at,
    row_number() OVER (PARTITION BY s.user_id ORDER BY s.created_at DESC, s.id) AS author_position
  FROM mix_shares s JOIN profiles p ON p.id = s.user_id JOIN mixes m ON m.id = s.mix_id
  WHERE s.created_at <= p_before AND m.is_public AND p.deactivated_at IS NULL
    AND (p_tab = 'following' OR (p.is_bot = false AND p.profile_visibility = 'Public'
      AND s.user_id IS DISTINCT FROM auth.uid()))
    AND (p_tab <> 'following' OR EXISTS (SELECT 1 FROM follows f
      WHERE f.follower_id = auth.uid() AND f.following_id = s.user_id))
    AND (p_before_key IS NULL OR s.created_at < p_before
      OR (s.created_at = p_before AND 'mix:' || s.id::text > p_before_key))
  ORDER BY s.created_at DESC, s.id LIMIT 150
), pool AS (
  SELECT 'rating'::text kind, id, created_at FROM rating_pool
    WHERE p_tab = 'following' OR author_position <= 12
  UNION ALL
  SELECT 'mix', id, created_at FROM shares
    WHERE p_tab = 'following' OR author_position <= 6
)
SELECT kind, id, created_at FROM pool
ORDER BY created_at DESC, kind || ':' || id::text
LIMIT CASE WHEN p_tab = 'following' THEN greatest(1, least(p_limit, 100)) ELSE 750 END;
$$;
GRANT EXECUTE ON FUNCTION get_home_feed_candidates(text, uuid[], text[], timestamptz, text, integer) TO anon, authenticated;

COMMIT;

-- Verify:
--   select policyname, cmd from pg_policies where tablename = 'rating_history';
--   -- re-rate an album as a test user, then:
--   select score, created_at, updated_at, reposted_at from ratings where id = '<rating id>';
