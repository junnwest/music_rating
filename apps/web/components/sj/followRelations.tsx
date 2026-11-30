'use client';

import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import Modal from './Modal';
import { useSession } from './SessionContext';
import { supabase } from '../../lib/supabaseClient';
import { useLanguage } from '../../lib/i18n';
import type { NotificationEntry } from './notifications';

/**
 * Follow buttons on notification rows, Instagram-style — web mirror of iOS
 * FollowRelations.swift. Confirm turns a request into "started following you"
 * with a Follow back button, and that button follows / requests / unfollows in
 * place. The server converts or deletes the notification itself (migration
 * 20261129000000), so a reload agrees with what this shows.
 *
 * The provider also renders the private-unfollow confirmation and the failure
 * dialog. In the header popover it wraps the whole bell, not the panel: the
 * dialog is portaled outside the panel, so clicking it closes the panel, and
 * the dialog has to outlive that.
 */

export type FollowState = 'none' | 'requested' | 'following';

export interface Relationship {
  state: FollowState;
  /** They follow you: an unfollowed button reads "Follow back". */
  followsYou: boolean;
  isPrivate: boolean;
}

interface FollowRelationsValue {
  relations: Record<string, Relationship>;
  busy: Set<string>;
  load: (ids: string[]) => Promise<void>;
  /** The row as it should read now: an answered request becomes "follow" or disappears. */
  display: (n: NotificationEntry) => NotificationEntry | null;
  /** Requests answered here, so lists can drop them from "pending". */
  isAnswered: (requesterId: string) => boolean;
  respond: (requesterId: string, accept: boolean) => void;
  tapFollow: (id: string, handle: string) => void;
}

const FollowRelationsContext = createContext<FollowRelationsValue | null>(null);

export function useFollowRelations(): FollowRelationsValue | null {
  return useContext(FollowRelationsContext);
}

/** Where `me` stands with one account, read back after a write. */
async function readState(me: string, id: string): Promise<FollowState> {
  if (!supabase) return 'none';
  const [{ data: f }, { data: r }] = await Promise.all([
    supabase.from('follows').select('follower_id').eq('follower_id', me).eq('following_id', id).maybeSingle(),
    supabase.from('follow_requests').select('requester_id').eq('requester_id', me).eq('target_id', id).maybeSingle(),
  ]);
  return f ? 'following' : r ? 'requested' : 'none';
}

export function FollowRelationsProvider({ children }: { children: ReactNode }) {
  const { t } = useLanguage();
  const { userId } = useSession();
  const [relations, setRelations] = useState<Record<string, Relationship>>({});
  const [confirmed, setConfirmed] = useState<Set<string>>(() => new Set());
  const [declined, setDeclined] = useState<Set<string>>(() => new Set());
  const [busy, setBusy] = useState<Set<string>>(() => new Set());
  const [pendingUnfollow, setPendingUnfollow] = useState<{ id: string; handle: string } | null>(null);
  const [failed, setFailed] = useState(false);

  const setBusyFor = useCallback((id: string, on: boolean) => {
    setBusy((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  const setStateFor = useCallback((id: string, state: FollowState) => {
    setRelations((prev) => (prev[id] ? { ...prev, [id]: { ...prev[id], state } } : prev));
  }, []);

  // One batch for every row, instead of a get_follow_state per row.
  const load = useCallback(
    async (ids: string[]) => {
      const unique = Array.from(new Set(ids.filter(Boolean)));
      if (!supabase || !userId || unique.length === 0) return;
      const [following, followers, requested, profiles] = await Promise.all([
        supabase.from('follows').select('following_id').eq('follower_id', userId).in('following_id', unique),
        supabase.from('follows').select('follower_id').eq('following_id', userId).in('follower_id', unique),
        supabase.from('follow_requests').select('target_id').eq('requester_id', userId).in('target_id', unique),
        supabase.from('profiles').select('id, profile_visibility').in('id', unique),
      ]);
      const followingSet = new Set((following.data ?? []).map((r) => r.following_id as string));
      const followerSet = new Set((followers.data ?? []).map((r) => r.follower_id as string));
      const requestedSet = new Set((requested.data ?? []).map((r) => r.target_id as string));
      const privateSet = new Set(
        (profiles.data ?? []).filter((p) => p.profile_visibility === 'Private').map((p) => p.id as string),
      );
      const fresh: Record<string, Relationship> = {};
      for (const id of unique) {
        fresh[id] = {
          state: followingSet.has(id) ? 'following' : requestedSet.has(id) ? 'requested' : 'none',
          followsYou: followerSet.has(id),
          isPrivate: privateSet.has(id),
        };
      }
      setRelations((prev) => ({ ...prev, ...fresh }));
    },
    [userId],
  );

  const display = useCallback(
    (n: NotificationEntry): NotificationEntry | null => {
      if (n.type !== 'follow_request' || !n.actor_id) return n;
      if (declined.has(n.actor_id)) return null;
      if (confirmed.has(n.actor_id)) return { ...n, type: 'follow' };
      return n;
    },
    [confirmed, declined],
  );

  const isAnswered = useCallback(
    (id: string) => confirmed.has(id) || declined.has(id),
    [confirmed, declined],
  );

  const respond = useCallback(
    async (requesterId: string, accept: boolean) => {
      if (!supabase) return;
      setBusyFor(requesterId, true);
      const { error } = await supabase.rpc('respond_follow_request', {
        p_requester: requesterId,
        p_accept: accept,
      });
      setBusyFor(requesterId, false);
      if (error) {
        console.error('[follow] respond_follow_request failed:', error.message);
        setFailed(true);
        return;
      }
      if (accept) {
        setConfirmed((prev) => new Set(prev).add(requesterId));
        setRelations((prev) =>
          prev[requesterId] ? { ...prev, [requesterId]: { ...prev[requesterId], followsYou: true } } : prev,
        );
        if (!relations[requesterId]) load([requesterId]);
      } else {
        setDeclined((prev) => new Set(prev).add(requesterId));
      }
    },
    [load, relations, setBusyFor],
  );

  // Follow back / Request / withdraw / unfollow, then read back what actually happened.
  const runToggle = useCallback(
    async (id: string) => {
      const rel = relations[id];
      if (!supabase || !userId || !rel) return;
      setBusyFor(id, true);
      if (rel.state === 'none') {
        // A follow on a private account becomes a request (DB trigger).
        await supabase.from('follows').insert({ follower_id: userId, following_id: id });
      } else {
        await Promise.all([
          supabase.from('follows').delete().eq('follower_id', userId).eq('following_id', id),
          supabase.from('follow_requests').delete().eq('requester_id', userId).eq('target_id', id),
        ]);
      }
      const state = await readState(userId, id);
      setStateFor(id, state);
      setBusyFor(id, false);
      if ((rel.state === 'none') === (state === 'none')) setFailed(true);
    },
    [relations, userId, setBusyFor, setStateFor],
  );

  const tapFollow = useCallback(
    (id: string, handle: string) => {
      const rel = relations[id];
      if (!rel) return;
      // Unfollowing a private account locks it again: confirm first, like the profile.
      if (rel.state === 'following' && rel.isPrivate) setPendingUnfollow({ id, handle });
      else runToggle(id);
    },
    [relations, runToggle],
  );

  const value = useMemo<FollowRelationsValue>(
    () => ({ relations, busy, load, display, isAnswered, respond, tapFollow }),
    [relations, busy, load, display, isAnswered, respond, tapFollow],
  );

  return (
    <FollowRelationsContext.Provider value={value}>
      {children}
      <Modal
        open={!!pendingUnfollow}
        onClose={() => setPendingUnfollow(null)}
        title={t('sj.profile.unfollowPrivateTitle').replace('{handle}', pendingUnfollow?.handle ?? '')}
        maxWidth="max-w-sm"
      >
        <div className="px-5 pb-5">
          <p className="text-[13.5px] text-muted">{t('sj.profile.unfollowPrivateBody')}</p>
          <div className="flex justify-end gap-2 mt-4">
            <button
              onClick={() => setPendingUnfollow(null)}
              className="px-4 py-2 rounded-[10px] text-[13.5px] font-medium text-muted hover:text-ink transition"
            >
              {t('sj.common.cancel')}
            </button>
            <button
              onClick={() => {
                const p = pendingUnfollow;
                setPendingUnfollow(null);
                if (p) runToggle(p.id);
              }}
              className="px-4 py-2 rounded-[10px] bg-red-500 text-white text-[13.5px] font-semibold hover:opacity-90 transition"
            >
              {t('sj.profile.unfollow')}
            </button>
          </div>
        </div>
      </Modal>
      <Modal open={failed} onClose={() => setFailed(false)} maxWidth="max-w-sm" showClose={false}>
        <div className="px-5 py-5">
          <p className="text-[14px] text-ink">{t('sj.notifications.actionFailed')}</p>
          <div className="flex justify-end mt-4">
            <button
              onClick={() => setFailed(false)}
              className="px-4 py-2 rounded-[10px] bg-ink text-page text-[13.5px] font-semibold hover:opacity-90 transition"
            >
              {t('sj.common.ok')}
            </button>
          </div>
        </div>
      </Modal>
    </FollowRelationsContext.Provider>
  );
}

/** Follow back / Follow / Request / Requested / Following. */
export function FollowRowButton({
  relationship,
  busy,
  onClick,
}: {
  relationship: Relationship;
  busy: boolean;
  onClick: () => void;
}) {
  const { t } = useLanguage();
  const active = relationship.state !== 'none';
  const label =
    relationship.state === 'following'
      ? t('sj.common.followingBtn')
      : relationship.state === 'requested'
        ? t('sj.common.requestedBtn')
        : relationship.followsYou
          ? t('sj.common.followBackBtn')
          : relationship.isPrivate
            ? t('sj.common.requestBtn')
            : t('sj.common.followBtn');
  return (
    <button
      onClick={onClick}
      disabled={busy}
      className={`shrink-0 px-3 py-1.5 rounded-lg text-[12px] font-semibold hover:opacity-90 disabled:opacity-50 transition ${
        active ? 'bg-divider/50 text-ink' : 'bg-accent text-white'
      }`}
    >
      {label}
    </button>
  );
}
