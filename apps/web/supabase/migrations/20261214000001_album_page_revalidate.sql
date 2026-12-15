-- ================================================================
-- Refresh cached album pages when their reviews change (2026-12-14)
-- ================================================================
-- Album pages are cached on the CDN for 7 days and now include the first page of reviews in
-- their HTML, so search engines can read them. Without this, a deleted or edited review, or one
-- from an account that just went private, would stay in the cached page for up to a week.
--
-- Ratings are written from many places (web, iOS, account deletion, pipeline merges), so the
-- refresh is triggered here: each relevant change POSTs to /api/revalidate/album via pg_net,
-- like the push webhook (20260703000002/3). It reuses that webhook's _app_config rows: the
-- site origin comes from push_webhook_url, the secret is push_webhook_secret (the route checks
-- it against PUSH_WEBHOOK_SECRET). Nothing new to configure. If those rows are missing the
-- triggers do nothing, and any error is swallowed: a failed refresh must never fail a rating.
--
-- Run in the Supabase SQL editor.
-- ================================================================

BEGIN;

CREATE OR REPLACE FUNCTION _notify_album_revalidate(payload jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  push_url text;
  secret   text;
BEGIN
  SELECT value INTO push_url FROM _app_config WHERE key = 'push_webhook_url';
  SELECT value INTO secret   FROM _app_config WHERE key = 'push_webhook_secret';
  IF push_url IS NULL OR secret IS NULL THEN
    RETURN; -- not configured: no-op
  END IF;

  PERFORM net.http_post(
    -- https://www.sillajuku.com/api/push/send-webhook -> https://www.sillajuku.com/api/revalidate/album
    url := regexp_replace(push_url, '/api/.*$', '') || '/api/revalidate/album',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-webhook-secret', secret),
    body := payload
  );
EXCEPTION WHEN OTHERS THEN
  RETURN;
END;
$$;

-- A rating was added, deleted, or its score / review / album changed. Other updates
-- (elo_score, reposted_at, status) don't change what the album page shows.
CREATE OR REPLACE FUNCTION _ratings_revalidate_album()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF old.release_group_id IS NOT NULL THEN
      PERFORM _notify_album_revalidate(jsonb_build_object('releaseGroupId', old.release_group_id));
    END IF;
    RETURN old;
  END IF;

  IF TG_OP = 'UPDATE'
     AND new.score IS NOT DISTINCT FROM old.score
     AND new.review_text IS NOT DISTINCT FROM old.review_text
     AND new.release_group_id IS NOT DISTINCT FROM old.release_group_id THEN
    RETURN new;
  END IF;

  IF new.release_group_id IS NOT NULL THEN
    PERFORM _notify_album_revalidate(jsonb_build_object('releaseGroupId', new.release_group_id));
  END IF;
  -- Moved to another album (a merge): the old page loses the rating too.
  IF TG_OP = 'UPDATE' AND old.release_group_id IS NOT NULL
     AND old.release_group_id IS DISTINCT FROM new.release_group_id THEN
    PERFORM _notify_album_revalidate(jsonb_build_object('releaseGroupId', old.release_group_id));
  END IF;
  RETURN new;
END;
$$;

DROP TRIGGER IF EXISTS trg_ratings_revalidate_album ON ratings;
CREATE TRIGGER trg_ratings_revalidate_album
  AFTER INSERT OR UPDATE OR DELETE ON ratings
  FOR EACH ROW EXECUTE FUNCTION _ratings_revalidate_album();

-- An account went private / public, was deactivated, or changed the name or photo shown next to
-- its reviews: refresh every album it rated (the route looks them up).
CREATE OR REPLACE FUNCTION _profiles_revalidate_albums()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM _notify_album_revalidate(jsonb_build_object('userId', new.id));
  RETURN new;
END;
$$;

DROP TRIGGER IF EXISTS trg_profiles_revalidate_albums ON profiles;
CREATE TRIGGER trg_profiles_revalidate_albums
  AFTER UPDATE ON profiles
  FOR EACH ROW
  WHEN (
    old.profile_visibility IS DISTINCT FROM new.profile_visibility
    OR old.catalog_visibility IS DISTINCT FROM new.catalog_visibility
    OR old.deactivated_at IS DISTINCT FROM new.deactivated_at
    OR old.username IS DISTINCT FROM new.username
    OR old.display_name IS DISTINCT FROM new.display_name
    OR old.avatar_url IS DISTINCT FROM new.avatar_url
  )
  EXECUTE FUNCTION _profiles_revalidate_albums();

COMMIT;
