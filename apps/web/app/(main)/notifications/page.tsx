'use client';

import { useEffect, useState } from 'react';
import { Bell, ChevronDown } from 'lucide-react';
import { useSession } from '../../../components/sj/SessionContext';
import { SkeletonBlock } from '../../../components/sj/Loading';
import Avatar from '../../../components/sj/Avatar';
import {
  FOLLOW_REQUEST_SELECT,
  NOTIFICATION_SELECT,
  NotificationRow,
  followActorIds,
  requestAsNotification,
  type FollowRequestEntry,
  type NotificationEntry,
} from '../../../components/sj/notifications';
import { FollowRelationsProvider, useFollowRelations } from '../../../components/sj/followRelations';
import { supabase } from '../../../lib/supabaseClient';
import { useLanguage } from '../../../lib/i18n';

/** Notifications — web sibling of iOS NotificationsView (marks all read on open). */
export default function NotificationsPage() {
  return (
    <FollowRelationsProvider>
      <NotificationsList />
    </FollowRelationsProvider>
  );
}

function NotificationsList() {
  const { t, lang } = useLanguage();
  const { userId, ready, refreshProfile } = useSession();
  const follow = useFollowRelations();
  const [notifications, setNotifications] = useState<NotificationEntry[]>([]);
  const [requests, setRequests] = useState<FollowRequestEntry[]>([]);
  const [showRequests, setShowRequests] = useState(false);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!ready || !supabase) return;
    if (!userId) {
      setLoading(false);
      return;
    }
    // The popover's "Follow requests" row links here with ?requests=1.
    if (new URLSearchParams(window.location.search).get('requests') === '1') setShowRequests(true);
    let cancelled = false;
    (async () => {
      const [{ data }, { data: reqs }] = await Promise.all([
        supabase!
          .from('notifications')
          .select(NOTIFICATION_SELECT)
          .eq('user_id', userId)
          .order('created_at', { ascending: false })
          .limit(60),
        supabase!
          .from('follow_requests')
          .select(FOLLOW_REQUEST_SELECT)
          .eq('target_id', userId)
          .order('created_at', { ascending: false }),
      ]);
      if (cancelled) return;
      const rows = (data as unknown as NotificationEntry[] | null) ?? [];
      const pending = (reqs as unknown as FollowRequestEntry[] | null) ?? [];
      await follow?.load([...followActorIds(rows), ...pending.map((r) => r.requester_id)]);
      if (cancelled) return;
      setNotifications(rows);
      setRequests(pending);
      setLoading(false);
      // Mark all read
      await supabase!
        .from('profiles')
        .update({ notifications_last_seen_at: new Date().toISOString() })
        .eq('id', userId);
      refreshProfile();
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, userId]);

  const pending = requests.filter((r) => !follow?.isAnswered(r.requester_id));
  const visible = notifications.filter((n) => (follow ? follow.display(n) : n));

  return (
    <div className="mx-auto max-w-2xl px-4 md:px-6 py-7">
      <h1 className="text-[20px] font-bold text-ink mb-4">{t('sj.nav.notifications')}</h1>
      {loading ? (
        <div className="space-y-2" aria-hidden>
          {Array.from({ length: 5 }).map((_, i) => (
            <SkeletonBlock key={i} className="h-14" />
          ))}
        </div>
      ) : visible.length === 0 && pending.length === 0 && !showRequests ? (
        <div className="py-24 flex flex-col items-center gap-3">
          <Bell size={38} className="text-divider" />
          <p className="text-[14.5px] text-muted">{t('sj.notifications.empty')}</p>
        </div>
      ) : (
        <>
          {/* Every pending request, however old -- the list below only holds the newest 60.
              Answered rows stay while it's open: confirmed ones turn into "started following
              you" with a Follow back button. */}
          {(pending.length > 0 || (showRequests && requests.length > 0)) && (
            <div className="mb-4 rounded-2xl bg-surface border border-divider/60 overflow-hidden">
              <button
                onClick={() => setShowRequests((v) => !v)}
                aria-expanded={showRequests}
                className="w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-page/60 transition"
              >
                <Avatar url={(pending[0] ?? requests[0])?.requester?.avatar_url} size={36} />
                <span className="flex-1 min-w-0">
                  <span className="block text-[13.5px] font-semibold text-ink">
                    {t('sj.notifications.followRequestsTitle')}
                  </span>
                  {pending.length > 0 && (
                    <span className="block text-[12px] text-muted mt-0.5 truncate">
                      {requestsSubtitle(pending, t)}
                    </span>
                  )}
                </span>
                <ChevronDown
                  size={16}
                  className={`shrink-0 text-muted transition-transform ${showRequests ? 'rotate-180' : ''}`}
                />
              </button>
              {showRequests && (
                <ul className="border-t border-divider divide-y divide-divider">
                  {requests.map((r) => (
                    <li key={r.requester_id}>
                      <NotificationRow n={requestAsNotification(r)} t={t} lang={lang} />
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
          {visible.length > 0 && (
            <ul className="rounded-2xl bg-surface border border-divider/60 divide-y divide-divider overflow-hidden">
              {visible.map((n) => (
                <li key={n.id}>
                  <NotificationRow n={n} t={t} lang={lang} />
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}

function requestsSubtitle(pending: FollowRequestEntry[], t: (key: string) => string): string {
  const first = `@${pending[0]?.requester?.username ?? pending[0]?.requester?.display_name ?? t('sj.common.someone')}`;
  return pending.length > 1
    ? t('sj.notifications.followRequestsMore').replace('{who}', first).replace('{n}', String(pending.length - 1))
    : first;
}
