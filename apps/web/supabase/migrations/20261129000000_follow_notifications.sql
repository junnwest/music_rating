-- ================================================================
-- Follow notifications, Instagram-style.  2026-11-29
-- ================================================================
-- Before this, confirming a follow request deleted its notification
-- (the follow_requests DELETE trigger) and the approval suppressed the
-- usual "started following you" -- so a confirmed follower left no
-- trace in your notifications at all. Now:
--
--   * Confirm: the "requested to follow you" row turns into "started
--     following you" in place (same created_at, so it doesn't move or
--     count as unread again; UPDATE, so no push). The apps show a
--     Follow back button on it.
--   * Delete (decline) and the requester cancelling still remove it.
--   * Going Public auto-approves pending requests the same way: each
--     request row turns into "started following you", with no new
--     rows and no burst of pushes (used to insert a fresh row + push
--     per requester).
--   * One row per person: a new follow / request from the same
--     account replaces the older follow / request row, and a repeat
--     "accepted your request" replaces the older one.
--   * Unfollowing removes that person's "started following you" row.
--   * follow_push_log: the push webhook (app/api/push/send-webhook)
--     sends at most one follow / request push per person per 24 h, so
--     follow-unfollow or request-cancel loops can't spam pushes. The
--     row itself always appears.
--
-- One-time cleanup at the end: duplicate "started following you" rows
-- from the same person (keeps the newest), and rows from people who no
-- longer follow you.
--
-- Run in the Supabase SQL editor.
-- ================================================================

BEGIN;

-- ── 1. Approve / decline ─────────────────────────────────────────
-- The follow is inserted BEFORE the request is deleted, so the
-- request's DELETE trigger (below) sees an approved request and
-- converts the notification instead of deleting it.
CREATE OR REPLACE FUNCTION respond_follow_request(p_requester uuid, p_accept boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_me uuid := auth.uid();
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'not authenticated';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM follow_requests
                 WHERE requester_id = p_requester AND target_id = v_me) THEN
    RETURN; -- already answered or cancelled
  END IF;

  IF p_accept THEN
    PERFORM set_config('sj.approving_follow', 'on', true);
    INSERT INTO follows (follower_id, following_id) VALUES (p_requester, v_me)
    ON CONFLICT DO NOTHING;
    PERFORM set_config('sj.approving_follow', 'off', true);
  END IF;

  DELETE FROM follow_requests WHERE requester_id = p_requester AND target_id = v_me;

  IF p_accept THEN
    DELETE FROM notifications
    WHERE user_id = p_requester AND actor_id = v_me AND type = 'follow_accept';
    INSERT INTO notifications (user_id, actor_id, type)
    VALUES (p_requester, v_me, 'follow_accept');
  END IF;
END;
$$;
REVOKE EXECUTE ON FUNCTION respond_follow_request(uuid, boolean) FROM anon;
GRANT EXECUTE ON FUNCTION respond_follow_request(uuid, boolean) TO authenticated;

-- ── 2. Request notifications ─────────────────────────────────────
CREATE OR REPLACE FUNCTION _notify_on_follow_request()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    DELETE FROM notifications
    WHERE user_id = NEW.target_id AND actor_id = NEW.requester_id
      AND type IN ('follow', 'follow_request');
    INSERT INTO notifications (user_id, actor_id, type)
    VALUES (NEW.target_id, NEW.requester_id, 'follow_request');
    RETURN NEW;
  END IF;

  IF EXISTS (SELECT 1 FROM follows
             WHERE follower_id = OLD.requester_id AND following_id = OLD.target_id) THEN
    -- Approved (respond_follow_request, or going Public).
    UPDATE notifications SET type = 'follow'
    WHERE user_id = OLD.target_id AND actor_id = OLD.requester_id AND type = 'follow_request';
  ELSE
    -- Declined or cancelled.
    DELETE FROM notifications
    WHERE user_id = OLD.target_id AND actor_id = OLD.requester_id AND type = 'follow_request';
  END IF;
  RETURN OLD;
END;
$$;

-- ── 3. Follow notifications ──────────────────────────────────────
-- Unchanged from 20260926000000 except the de-duplication.
CREATE OR REPLACE FUNCTION _notify_on_follow()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF current_setting('sj.approving_follow', true) = 'on' THEN
    RETURN NEW; -- an approved request: its row is converted instead
  END IF;
  DELETE FROM notifications
  WHERE user_id = NEW.following_id AND actor_id = NEW.follower_id
    AND type IN ('follow', 'follow_request');
  INSERT INTO notifications (user_id, actor_id, type)
  VALUES (NEW.following_id, NEW.follower_id, 'follow');
  RETURN NEW;
END;
$$;

-- Unfollowed (or removed as a follower): the "started following you"
-- row is no longer true.
CREATE OR REPLACE FUNCTION _sj_clear_follow_notice()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  DELETE FROM notifications
  WHERE user_id = OLD.following_id AND actor_id = OLD.follower_id AND type = 'follow';
  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS trg_clear_follow_notice ON follows;
CREATE TRIGGER trg_clear_follow_notice
  AFTER DELETE ON follows
  FOR EACH ROW EXECUTE FUNCTION _sj_clear_follow_notice();

-- ── 4. Going Public ──────────────────────────────────────────────
-- Approves pending requests like respond_follow_request does: no new
-- "started following you" rows (and pushes); the request rows convert.
CREATE OR REPLACE FUNCTION _sj_on_visibility_change()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF OLD.profile_visibility = 'Private' AND NEW.profile_visibility = 'Public' THEN
    PERFORM set_config('sj.approving_follow', 'on', true);
    INSERT INTO follows (follower_id, following_id)
    SELECT requester_id, target_id FROM follow_requests WHERE target_id = NEW.id
    ON CONFLICT DO NOTHING;
    PERFORM set_config('sj.approving_follow', 'off', true);
    DELETE FROM follow_requests WHERE target_id = NEW.id;
  END IF;
  RETURN NEW;
END;
$$;

-- ── 5. Push cooldown ─────────────────────────────────────────────
-- Read and written only by the push webhook (service role). RLS on
-- with no policies: no client access.
CREATE TABLE IF NOT EXISTS follow_push_log (
  user_id   uuid NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  actor_id  uuid NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  pushed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, actor_id)
);
ALTER TABLE follow_push_log ENABLE ROW LEVEL SECURITY;

-- ── 6. One-time cleanup ──────────────────────────────────────────
-- "Started following you" from someone who no longer follows you.
DELETE FROM notifications n
WHERE n.type = 'follow'
  AND NOT EXISTS (SELECT 1 FROM follows f
                  WHERE f.follower_id = n.actor_id AND f.following_id = n.user_id);

-- Duplicates from the same person: keep the newest.
DELETE FROM notifications n
USING notifications newer
WHERE n.type = 'follow' AND newer.type = 'follow'
  AND newer.user_id = n.user_id AND newer.actor_id = n.actor_id
  AND (newer.created_at, newer.id) > (n.created_at, n.id);

COMMIT;
