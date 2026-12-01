'use client';

import Link from 'next/link';
import { Bell, Heart, MessageSquare, Star, UserCheck, UserPlus } from 'lucide-react';
import Avatar from './Avatar';
import { displayName, relativeTime } from '../../lib/sj/display';
import { FollowRowButton, useFollowRelations } from './followRelations';

/** Shared between the notifications page and the top-bar popover. */

export interface NotificationEntry {
  id: string;
  type: string;
  created_at: string;
  rating_id: string | null;
  mix_id: string | null;
  mix_share_id: string | null;
  actor_id: string | null;
  /** following_rating only: consecutive ratings folded into this row (20261017000001). */
  group_count: number | null;
  actor: { username: string | null; display_name: string | null; avatar_url: string | null } | null;
  rating: {
    release_groups: {
      id: string;
      title: string;
      artist_display: string;
      native_title: string | null;
      artists: { name_native: string | null } | null;
    } | null;
  } | null;
  mix: { id: string; name: string } | null;
  mix_share: { mixes: { id: string; name: string } | null } | null;
}

export const NOTIFICATION_SELECT =
  'id, type, created_at, rating_id, mix_id, mix_share_id, actor_id, group_count, ' +
  'actor:actor_id(username, display_name, avatar_url), ' +
  'rating:rating_id(release_groups(id, title, artist_display, native_title, ' +
  'artists!release_groups_primary_artist_id_fkey(name_native))), ' +
  'mix:mix_id(id, name), ' +
  'mix_share:mix_share_id(mixes(id, name))';

export function notificationBody(
  n: NotificationEntry,
  t: (key: string) => string,
): string {
  const who = `@${n.actor?.username ?? n.actor?.display_name ?? 'someone'}`;
  const rg = n.rating?.release_groups;
  const title = rg ? displayName(rg.title, rg.native_title) : null;
  switch (n.type) {
    case 'like':
      return title
        ? t('sj.notifications.likedOf').replace('{who}', who).replace('{title}', title)
        : t('sj.notifications.liked').replace('{who}', who);
    case 'comment':
      return title
        ? t('sj.notifications.commentedOn').replace('{who}', who).replace('{title}', title)
        : t('sj.notifications.commented').replace('{who}', who);
    case 'follow':
      return t('sj.notifications.followed').replace('{who}', who);
    case 'follow_request':
      return t('sj.notifications.followRequested').replace('{who}', who);
    case 'follow_accept':
      return t('sj.notifications.followAccepted').replace('{who}', who);
    case 'mix_like':
      return n.mix?.name
        ? t('sj.notifications.mixLikedNamed').replace('{who}', who).replace('{title}', n.mix.name)
        : t('sj.notifications.mixLiked').replace('{who}', who);
    case 'mix_share_like':
      return t('sj.notifications.mixShareLiked').replace('{who}', who);
    case 'mix_share_comment':
      return t('sj.notifications.mixShareCommented').replace('{who}', who);
    case 'following_rating':
      if ((n.group_count ?? 1) > 1) {
        return t('sj.notifications.followingRatedMany')
          .replace('{who}', who)
          .replace('{n}', String(n.group_count));
      }
      return title
        ? t('sj.notifications.followingRatedOf').replace('{who}', who).replace('{title}', title)
        : t('sj.notifications.followingRated').replace('{who}', who);
    case 'following_comment':
      return title
        ? t('sj.notifications.followingCommentedOn').replace('{who}', who).replace('{title}', title)
        : t('sj.notifications.followingCommented').replace('{who}', who);
    default:
      return t('sj.notifications.interacted').replace('{who}', who);
  }
}

// A like/comment notification is about a specific post (the rating, with its own review
// text/like-comment thread) -- linking to the bare album page loses that entirely (it only
// shows aggregate community stats, never individual posts). These route to the dedicated
// /post page instead -- web sibling of iOS's albumPostDestination.
export function notificationHref(n: NotificationEntry): string | null {
  // A grouped "rated n albums" is several posts -- their profile shows them all.
  if (n.type === 'following_rating' && (n.group_count ?? 1) > 1 && n.actor?.username) {
    return `/profile/${n.actor.username}`;
  }
  if (
    (n.type === 'like' || n.type === 'comment' || n.type === 'following_rating' || n.type === 'following_comment') &&
    n.rating_id
  ) {
    return `/post/${n.rating_id}`;
  }
  if ((n.type === 'follow' || n.type === 'follow_request' || n.type === 'follow_accept') && n.actor?.username) {
    return `/profile/${n.actor.username}`;
  }
  if (n.type === 'mix_like' && n.mix) {
    return `/mix/${n.mix.id}`;
  }
  if ((n.type === 'mix_share_like' || n.type === 'mix_share_comment') && n.mix_share?.mixes) {
    return `/mix/${n.mix_share.mixes.id}`;
  }
  return null;
}

function typeBadgeStyle(type: string): { icon: typeof Heart; className: string } {
  switch (type) {
    case 'like':
    case 'mix_like':
    case 'mix_share_like':
      return { icon: Heart, className: 'bg-red-500 text-white' };
    case 'comment':
    case 'mix_share_comment':
    case 'following_comment':
      return { icon: MessageSquare, className: 'bg-accent text-white' };
    case 'following_rating':
      return { icon: Star, className: 'bg-accent text-white' };
    case 'follow':
    case 'follow_request':
      return { icon: UserPlus, className: 'bg-accent text-white' };
    case 'follow_accept':
      return { icon: UserCheck, className: 'bg-accent text-white' };
    default:
      return { icon: Bell, className: 'bg-muted text-white' };
  }
}

export function NotificationRow({
  n: raw,
  t,
  lang,
  onNavigate,
  compact = false,
}: {
  n: NotificationEntry;
  t: (key: string) => string;
  lang: 'en' | 'ko';
  onNavigate?: () => void;
  compact?: boolean;
}) {
  // Follow requests are answered inline (Confirm / Delete). Confirming turns the
  // row into "started following you" with a Follow back button, Instagram-style;
  // declining removes it. Both need a FollowRelationsProvider above.
  const follow = useFollowRelations();
  const n = follow ? follow.display(raw) : raw;
  if (!n) return null;

  const to = notificationHref(n);
  const avatarSize = compact ? 32 : 36;
  const badge = typeBadgeStyle(n.type);
  const Icon = badge.icon;
  const actorId = n.actor_id;
  const relationship = follow && actorId ? follow.relations[actorId] : undefined;
  const busy = !!(follow && actorId && follow.busy.has(actorId));

  const inner = (
    <span className={`flex items-start gap-3 ${compact ? 'px-3.5 py-2.5' : 'px-4 py-3'}`}>
      <span className="relative shrink-0" style={{ width: avatarSize, height: avatarSize }}>
        <Avatar url={n.actor?.avatar_url} size={avatarSize} />
        <span
          className={`absolute -bottom-0.5 -right-0.5 flex items-center justify-center w-[18px] h-[18px] rounded-full ring-2 ring-surface ${badge.className}`}
        >
          <Icon size={9} strokeWidth={2.5} className={n.type.includes('like') ? 'fill-current' : ''} />
        </span>
      </span>
      <span className="min-w-0">
        <span className={`block ${compact ? 'text-[13px]' : 'text-[13.5px]'} text-ink`}>
          {notificationBody(n, t)}
        </span>
        <span className="block text-[12px] text-muted mt-0.5">
          {relativeTime(n.created_at, lang)}
        </span>
      </span>
    </span>
  );
  const linked = to ? (
    <Link href={to} onClick={onNavigate} className="block flex-1 min-w-0 hover:bg-page/60 transition">
      {inner}
    </Link>
  ) : (
    inner
  );

  if (follow && actorId && n.type === 'follow_request') {
    return (
      <span className="flex items-center gap-1.5 pr-3">
        {linked}
        <button
          onClick={() => follow.respond(actorId, true)}
          disabled={busy}
          className="shrink-0 px-3 py-1.5 rounded-lg bg-accent text-white text-[12px] font-semibold hover:opacity-90 disabled:opacity-50 transition"
        >
          {t('sj.common.confirmBtn')}
        </button>
        <button
          onClick={() => follow.respond(actorId, false)}
          disabled={busy}
          className="shrink-0 px-3 py-1.5 rounded-lg bg-divider/50 text-ink text-[12px] font-semibold hover:opacity-90 disabled:opacity-50 transition"
        >
          {t('sj.common.delete')}
        </button>
      </span>
    );
  }
  if (follow && actorId && n.type === 'follow' && relationship) {
    return (
      <span className="flex items-center gap-1.5 pr-3">
        {linked}
        <FollowRowButton
          relationship={relationship}
          busy={busy}
          onClick={() => follow.tapFollow(actorId, n.actor?.username ?? n.actor?.display_name ?? '')}
        />
      </span>
    );
  }
  return linked;
}

/** The people whose follow buttons the given rows need. */
export function followActorIds(rows: NotificationEntry[]): string[] {
  return rows
    .filter((n) => n.type === 'follow' || n.type === 'follow_request')
    .map((n) => n.actor_id)
    .filter((id): id is string => !!id);
}

/** A pending request (follow_requests row), with the requester embedded. */
export interface FollowRequestEntry {
  requester_id: string;
  created_at: string;
  requester: { username: string | null; display_name: string | null; avatar_url: string | null } | null;
}

export const FOLLOW_REQUEST_SELECT = 'requester_id, created_at, requester:requester_id(username, display_name, avatar_url)';

/** A request shaped as its notification, so it renders with NotificationRow. */
export function requestAsNotification(r: FollowRequestEntry): NotificationEntry {
  return {
    id: `request-${r.requester_id}`,
    type: 'follow_request',
    created_at: r.created_at,
    rating_id: null,
    mix_id: null,
    mix_share_id: null,
    actor_id: r.requester_id,
    group_count: null,
    actor: r.requester,
    rating: null,
    mix: null,
    mix_share: null,
  };
}
