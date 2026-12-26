'use client';

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  Settings,
  LayoutGrid,
  ListMusic,
  BarChart3,
  Clock,
  Globe,
  ChevronRight,
  Trash2,
  Newspaper,
  List as ListIcon,
  Plus,
  ExternalLink,
  Lock,
  Bell,
  BellRing,
  Link2,
} from 'lucide-react';
import Modal from './Modal';
import { useContextMenuFor, openInNewTab } from './ContextMenu';
import Avatar from './Avatar';
import { Skeleton, SkeletonLine, SkeletonRows } from './Loading';
import ProfilePostCard from './ProfilePostCard';
import ProfileRatingEditor from './ProfileRatingEditor';
import MixPostCard from './MixPostCard';
import MixKindPicker from './MixKindPicker';
import type { MixKind } from '../../lib/sj/mixes';
import ProfileStats from './ProfileStats';
import { BADGE_COLUMNS, ProfileBadges, type BadgeFields } from './UserBadges';
import FoundingLineage from './FoundingLineage';
import { useSession } from './SessionContext';
import { useMixName, useMixTarget } from './MixTargetContext';
import { supabase } from '../../lib/supabaseClient';
import { useLanguage } from '../../lib/i18n';
import { displayName } from '../../lib/sj/display';
import { renderableSocialLinks, socialLinkPlatform } from '../../lib/socialLinks';
import { SOCIAL_ICON_PATHS } from '../../lib/socialIcons';
import {
  getFoundingMember,
  listInvitees,
  countInvitees,
  setTeamTagVisibility,
  type FoundingMember,
  type Invitee,
} from '../../lib/sj/founding';
import ProfileRatedList, {
  FULL_RANGE,
  RatedFilterBar,
  RatedSectionTabs,
  effectiveScore,
  kindOf,
  type RatedBucket,
  type RatedSection,
  type RatedSortCol,
  type ScoreRange,
} from './ProfileRatedList';
import { RG_EMBED_NATIVE } from '../../lib/sj/data';
import {
  loadMixShares,
  loadMixShareSocial,
  setMixShareLike,
  type MixSharePost,
} from '../../lib/sj/mixShares';
import type { MixRow } from '../../lib/db/types';

const SKIP_DELETE_CONFIRM_KEY = 'sj:skipDeleteRatingConfirm';

function ProfileBio({ text }: { text: string }) {
  const { t } = useLanguage();
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const ref = useRef<HTMLParagraphElement>(null);

  // Layout effect: measured before the first paint, so the "more" button is there from the
  // start instead of appearing a frame later and pushing the tabs down. (Never server-rendered:
  // the profile only renders after its client-side load.)
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setOverflows(el.scrollHeight > el.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [text]);

  return <div className="mt-1">
    <p ref={ref} className={`text-[13.5px] text-muted whitespace-pre-wrap break-words ${expanded ? '' : 'line-clamp-3'}`}>{text}</p>
    {(overflows || expanded) && <button type="button" onClick={() => setExpanded((v) => !v)} className="mt-0.5 text-[12px] font-semibold text-accent hover:underline">
      {t(expanded ? 'sj.commentsSection.less' : 'sj.commentsSection.more')}
    </button>}
  </div>;
}

function ProfileLinks({ links }: { links: string[] }) {
  if (!links.length) return null;
  return <div className="mt-2 flex flex-wrap gap-1.5">
    {links.map((url) => {
      const { label, icon } = socialLinkPlatform(url);
      return <a
        key={url}
        href={url}
        target="_blank"
        rel="noopener noreferrer nofollow ugc"
        title={url}
        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full border border-divider text-[12px] font-medium text-ink hover:bg-surface transition"
      >
        {icon
          ? <svg viewBox="0 0 24 24" width={12} height={12} fill="currentColor" aria-hidden="true"><path d={SOCIAL_ICON_PATHS[icon]} /></svg>
          : <Link2 size={12} className="text-muted" />}
        {label}
      </a>;
    })}
  </div>;
}

export interface ProfileRatingItem {
  ratingId: string;
  key: string;
  isSong: boolean;
  recordingId: string | null;
  releaseGroupId: string | null;
  title: string;
  artistLine: string;
  artistId: string | null;
  artistName: string;
  coverUrl: string | null;
  releaseType: string | null;
  score: number | null;
  reviewText: string | null;
  createdAt: string | null;
  releaseTitle: string;
  releaseArtist: string;
}

type ProfileTab = 'rated' | 'lists' | 'stats';

/** Longest the profile skeleton waits for its badges and founding block. */
const EXTRAS_WAIT_MS = 1000;

/** A profile's latest album and song ratings (60 each), as list rows. Starts
 *  alongside get_follow_state in load() rather than after it. */
async function loadRatingItems(
  uid: string,
): Promise<{ albumItems: ProfileRatingItem[]; songItems: ProfileRatingItem[] }> {
  if (!supabase) return { albumItems: [], songItems: [] };
  // Album ratings
  const albumP = supabase
    .from('ratings')
    .select(`id, score, review_text, created_at, ${RG_EMBED_NATIVE}`)
    .eq('user_id', uid)
    .order('created_at', { ascending: false })
    .limit(60);

  // Song ratings (recordings + covers via canonical release)
  const songP = (async (): Promise<ProfileRatingItem[]> => {
    const { data: raw } = await supabase!
      .from('track_ratings')
      .select(
        'id, recording_id, score, created_at, recordings(id, title, artist_display, primary_artist_id)',
      )
      .eq('user_id', uid)
      .order('created_at', { ascending: false })
      .limit(60);
    const rows = (raw as any[] | null) ?? [];
    if (rows.length === 0) return [];
    const { data: coverRows } = await supabase!
      .from('release_tracks')
      .select(
        'recording_id, releases(is_canonical, release_groups(id, title, artist_display, primary_artist_id, cover_url))',
      )
      .in('recording_id', rows.map((r) => r.recording_id));
    const rgMap: Record<string, any> = {};
    for (const row of (coverRows as any[] | null) ?? []) {
      const rg = row.releases?.release_groups;
      if (!rg) continue;
      if (row.releases?.is_canonical || !rgMap[row.recording_id]) rgMap[row.recording_id] = rg;
    }
    return rows.map((r) => {
      const rg = rgMap[r.recording_id];
      return {
        ratingId: r.id,
        key: `s-${r.recording_id}`,
        isSong: true,
        recordingId: r.recording_id,
        releaseGroupId: rg?.id ?? null,
        title: r.recordings?.title ?? 'Unknown Track',
        artistLine: `${rg?.title ?? ''} · ${rg?.artist_display ?? r.recordings?.artist_display ?? ''}`,
        artistId: r.recordings?.primary_artist_id ?? rg?.primary_artist_id ?? null,
        artistName: rg?.artist_display ?? r.recordings?.artist_display ?? '',
        coverUrl: rg?.cover_url ?? null,
        releaseType: null,
        score: r.score,
        reviewText: null,
        createdAt: r.created_at,
        releaseTitle: rg?.title ?? '',
        releaseArtist: rg?.artist_display ?? '',
      };
    });
  })();

  const [{ data: albumRows }, songItems] = await Promise.all([albumP, songP]);

  const albumItems: ProfileRatingItem[] = ((albumRows as any[] | null) ?? []).map((r) => {
    const rg = r.release_groups;
    return {
      ratingId: r.id,
      key: `a-${r.id}`,
      isSong: false,
      recordingId: null,
      releaseGroupId: rg?.id ?? null,
      title: rg ? displayName(rg.title, rg.native_title) : '',
      artistLine: rg ? displayName(rg.artist_display, rg.artists?.name_native) : '',
      artistId: rg?.primary_artist_id ?? null,
      artistName: rg ? displayName(rg.artist_display, rg.artists?.name_native) : '',
      coverUrl: rg?.cover_url ?? null,
      releaseType: rg?.release_group_type ?? null,
      score: r.score,
      reviewText: r.review_text,
      createdAt: r.created_at,
      releaseTitle: rg?.title ?? '',
      releaseArtist: rg?.artist_display ?? '',
    };
  });

  return { albumItems, songItems };
}

/**
 * Profile — shared by the own-profile page and /profile/[username].
 * Mirrors iOS ProfileView (self) and UserProfileView (other): header stats,
 * Rated (list/posts) · Lists · Stats tabs, follow/unfollow, follow lists.
 */
export default function ProfileView({ username }: { username?: string }) {
  const { t } = useLanguage();
  const router = useRouter();
  const { userId: myId, profile: myProfile, ready, signOut, requireAuth } = useSession();

  const isSelf = !username;

  const [targetId, setTargetId] = useState<string | null>(null);
  const [display, setDisplay] = useState<{
    username: string | null;
    displayName: string | null;
    bio: string | null;
    socialLinks: string[];
    avatarUrl: string | null;
  } | null>(null);
  const [items, setItems] = useState<ProfileRatingItem[]>([]);
  // Exact ratings total for the header stat. `items` is a page (60 albums +
  // 60 songs), so its length undercounts heavy raters — and disagreed with the
  // Taste page's "rated" figure, which counts everything.
  const [ratedTotal, setRatedTotal] = useState<number | null>(null);
  const [followerCount, setFollowerCount] = useState(0);
  const [followingCount, setFollowingCount] = useState(0);
  // 'requested' = a pending follow request to a private account.
  const [followState, setFollowState] = useState<'none' | 'requested' | 'following'>('none');
  /** They follow you: an unfollowed button reads "Follow back" (Instagram). */
  const [followsYou, setFollowsYou] = useState(false);
  const [isPrivate, setIsPrivate] = useState(false);
  // Post notifications for this account (activity_subscriptions, migration
  // 20261017000000) — only offered while following.
  const [notifyPosts, setNotifyPosts] = useState(false);
  // False when this is someone else's private account and we're not an
  // approved follower: only the header is shown.
  const [canView, setCanView] = useState(true);
  const [confirmUnfollow, setConfirmUnfollow] = useState(false);
  const [isBlocked, setIsBlocked] = useState(false);
  const [likeCounts, setLikeCounts] = useState<Record<string, number>>({});
  const [commentCounts, setCommentCounts] = useState<Record<string, number>>({});
  const [likedIds, setLikedIds] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);

  const [tab, setTab] = useState<ProfileTab>('rated');
  const [section, setSection] = useState<RatedSection>('albums');
  const [range, setRange] = useState<ScoreRange>(FULL_RANGE);
  const [sortCol, setSortCol] = useState<RatedSortCol>('date');
  const [sortDesc, setSortDesc] = useState(true);
  // The table mode is gone — list and table were the same rows at two widths,
  // so they merged into one responsive view (see ProfileRatedList).
  const [displayMode, setDisplayMode] = useState<'list' | 'posts'>('list');
  // Your mix posts (mix_shares) — interleaved into posts mode, like iOS.
  const [mixPosts, setMixPosts] = useState<MixSharePost[]>([]);
  const [mixPostSocial, setMixPostSocial] = useState<{
    likes: Record<string, number>;
    comments: Record<string, number>;
    liked: Set<string>;
  }>({ likes: {}, comments: {}, liked: new Set() });
  const [followModal, setFollowModal] = useState<null | 'following' | 'followers'>(null);
  const [pendingDelete, setPendingDelete] = useState<ProfileRatingItem | null>(null);
  const [editingRating, setEditingRating] = useState<ProfileRatingItem | null>(null);
  const [skipDeleteConfirmChecked, setSkipDeleteConfirmChecked] = useState(false);

  // Founding badge + lineage — independent of the main `load()` above (own
  // fetch, own loading state) so a slow/failed founding-data lookup never
  // blocks or breaks the rest of the profile.
  // Badges beside the @handle (components/sj/UserBadges.tsx): verified, founding
  // number (migration 20260926000003), quest color, and which one posts show
  // (featured_badge, 20260928000002). Own query so a missing column can't break the profile.
  const [badgeFields, setBadgeFields] = useState<BadgeFields | null>(null);
  // The badges and the founding block sit above the tabs, so arriving after the
  // rest of the profile pushed everything below them down. The skeleton stays
  // up until both have answered, or for at most EXTRAS_WAIT_MS once the profile
  // id is known, so a slow lookup still can't hold the page.
  const [badgesDoneFor, setBadgesDoneFor] = useState<string | null>(null);
  const [foundingDoneFor, setFoundingDoneFor] = useState<string | null>(null);
  const [extrasWaitOverFor, setExtrasWaitOverFor] = useState<string | null>(null);
  useEffect(() => {
    if (!targetId) return;
    const timer = setTimeout(() => setExtrasWaitOverFor(targetId), EXTRAS_WAIT_MS);
    return () => clearTimeout(timer);
  }, [targetId]);
  const extrasReady =
    !!targetId &&
    (extrasWaitOverFor === targetId || (badgesDoneFor === targetId && foundingDoneFor === targetId));
  useEffect(() => {
    if (!supabase || !targetId) return;
    let cancelled = false;
    supabase
      .from('profiles')
      .select(BADGE_COLUMNS)
      .eq('id', targetId)
      .maybeSingle()
      .then(
        ({ data }) => {
          if (cancelled) return;
          setBadgeFields((data as BadgeFields | null) ?? null);
          setBadgesDoneFor(targetId);
        },
        () => {
          if (!cancelled) setBadgesDoneFor(targetId);
        },
      );
    return () => {
      cancelled = true;
    };
  }, [targetId]);

  const [founding, setFounding] = useState<{
    member: FoundingMember;
    inviter: { username: string | null; display_name: string | null; avatar_url: string | null } | null;
  } | null>(null);
  const [invitees, setInvitees] = useState<Invitee[]>([]);
  const [inviteesTotal, setInviteesTotal] = useState(0);
  const INVITEES_PAGE = 3;

  useEffect(() => {
    if (!targetId) return;
    let cancelled = false;
    (async () => {
      try {
        const [fm, total, page] = await Promise.all([
          getFoundingMember(targetId),
          countInvitees(targetId),
          listInvitees(targetId, INVITEES_PAGE),
        ]);
        if (cancelled) return;
        setFounding(fm);
        setInviteesTotal(total);
        setInvitees(page);
      } finally {
        if (!cancelled) setFoundingDoneFor(targetId);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [targetId]);

  const loadMoreInvitees = useCallback(async () => {
    if (!targetId) return;
    const all = await listInvitees(targetId, inviteesTotal);
    setInvitees(all);
  }, [targetId, inviteesTotal]);

  /** Opens the delete-confirm modal, unless the user previously checked
   *  "Don't ask again" for it (persisted per-browser, not per-account, since
   *  it's a local UI preference rather than data). */
  const requestDeleteRating = useCallback((item: ProfileRatingItem) => {
    if (typeof window !== 'undefined' && localStorage.getItem(SKIP_DELETE_CONFIRM_KEY) === '1') {
      deleteRating(item);
      return;
    }
    setPendingDelete(item);
  }, []);

  // The skeleton is for the first load of a profile only: a re-load (after a
  // follow/unfollow or block) keeps the page on screen instead of flashing it.
  const loadedFor = useRef<string | null>(null);

  const load = useCallback(async () => {
    if (!supabase) return;
    const loadKey = username ?? '@self';
    if (loadedFor.current !== loadKey) setLoading(true);
    loadedFor.current = loadKey;

    // Resolve target user
    let uid: string | null = null;
    if (isSelf) {
      uid = myId ?? null;
      if (uid && myProfile) {
        setDisplay({
          username: myProfile.username,
          displayName: myProfile.display_name,
          bio: myProfile.bio,
          socialLinks: renderableSocialLinks(myProfile.social_links),
          avatarUrl: myProfile.avatar_url,
        });
      }
    } else {
      const { data } = await supabase
        .from('profiles')
        .select('id, username, display_name, bio, social_links, avatar_url')
        .eq('username', username)
        .maybeSingle();
      const p = data as any;
      if (!p) {
        setNotFound(true);
        setLoading(false);
        return;
      }
      uid = p.id;
      setDisplay({
        username: p.username,
        displayName: p.display_name,
        bio: p.bio,
        socialLinks: renderableSocialLinks(p.social_links),
        avatarUrl: p.avatar_url,
      });
    }
    if (!uid) {
      setLoading(false);
      return;
    }
    setTargetId(uid);

    // Everything below depends only on uid, so it all starts at once instead of
    // one round trip after another (the profile took ~2 s on a phone when these
    // ran in sequence). The ratings queries run before we know whether the
    // account is private; RLS hides a private account's rows anyway, and we
    // drop them below when it can't be viewed.
    const blockP =
      !isSelf && myId
        ? supabase.from('blocked_users').select('blocked_id').eq('blocker_id', myId).eq('blocked_id', uid)
        : null;
    const subP =
      !isSelf && myId
        ? supabase.from('activity_subscriptions').select('target_id').eq('subscriber_id', myId).eq('target_id', uid)
        : null;
    const ratingsP = loadRatingItems(uid);

    // Counts + follow relationship in one call (get_follow_state, migration
    // 20260926000000). Counts come from here rather than counting rows,
    // because a private account's rows are hidden from non-followers.
    const { data: stateRows } = await supabase.rpc('get_follow_state', { p_user_id: uid });
    const fs = (stateRows as any[] | null)?.[0];
    // Deactivated accounts read as not found to everyone but themselves.
    if (!isSelf && fs?.is_deactivated) {
      setNotFound(true);
      setLoading(false);
      return;
    }
    const visible = isSelf || (fs?.can_view ?? true);
    setFollowerCount(Number(fs?.followers_count ?? 0));
    setFollowingCount(Number(fs?.following_count ?? 0));
    setRatedTotal(fs ? Number(fs.ratings_count) : null);
    setFollowState(fs?.is_following ? 'following' : fs?.is_requested ? 'requested' : 'none');
    setFollowsYou(!isSelf && !!fs?.follows_you);
    setIsPrivate(!!fs?.is_private);
    setCanView(visible);

    if (blockP && subP) {
      const [{ data: blockRows }, { data: subRows }] = await Promise.all([blockP, subP]);
      setIsBlocked(((blockRows as any[] | null) ?? []).length > 0);
      setNotifyPosts(!!fs?.is_following && ((subRows as any[] | null) ?? []).length > 0);
    }

    if (!visible) {
      setItems([]);
      setLoading(false);
      return;
    }

    const { albumItems, songItems } = await ratingsP;

    setItems([...albumItems, ...songItems]);
    // The counts below only show in posts mode (your own profile, not the default view), so the
    // page doesn't wait a further round trip for them.
    setLoading(false);

    // Like/comment counts for posts mode -- album ratings only; a song rating is a score,
    // not a post (2026-10-06).
    const ratingIds = albumItems.map((i) => i.ratingId);
    const lc: Record<string, number> = {};
    const cc: Record<string, number> = {};
    const liked = new Set<string>();

    const albumCountsP =
      ratingIds.length > 0
        ? Promise.all([
            supabase.from('rating_likes').select('rating_id').in('rating_id', ratingIds),
            supabase.from('rating_comments').select('rating_id').in('rating_id', ratingIds),
            myId
              ? supabase
                  .from('rating_likes')
                  .select('rating_id')
                  .eq('user_id', myId)
                  .in('rating_id', ratingIds)
              : Promise.resolve({ data: null }),
          ])
        : null;
    const albumCounts = await albumCountsP;
    if (albumCounts) {
      const [likesRes, commentsRes, myLikesRes] = albumCounts;
      for (const r of (likesRes.data as any[] | null) ?? []) lc[r.rating_id] = (lc[r.rating_id] ?? 0) + 1;
      for (const r of (commentsRes.data as any[] | null) ?? []) cc[r.rating_id] = (cc[r.rating_id] ?? 0) + 1;
      for (const r of (myLikesRes.data as any[] | null) ?? []) liked.add(r.rating_id);
    }
    setLikeCounts(lc);
    setCommentCounts(cc);
    setLikedIds(liked);
    setLoading(false);
  }, [isSelf, myId, myProfile, username]);

  useEffect(() => {
    if (ready) {
      if (isSelf && !myId) {
        router.replace('/login');
        return;
      }
      load();
    }
  }, [ready, isSelf, myId, load, router]);

  /** Per-bucket totals, so the filter bar can hide buckets nobody has. */
  const kindCounts = useMemo(() => {
    const c: Record<RatedBucket, number> = { albums: 0, eps: 0, singles: 0, songs: 0 };
    for (const i of items) c[kindOf(i)] += 1;
    return c;
  }, [items]);

  // Mix posts join the Albums posts view only while its filters mean "everything, by
  // date" — score filters and other sorts describe ratings, which a mix post isn't.
  // Albums only, so they show once rather than on every type tab.
  function withMixPosts<T extends { createdAt: string | null }>(
    list: T[],
  ): (T | { mixPost: MixSharePost; createdAt: string })[] {
    const rangeActive = range[0] !== FULL_RANGE[0] || range[1] !== FULL_RANGE[1];
    // Album-Mix posts only: song-Mix posts show in the feed and on the Mix tab.
    const albumMixPosts = mixPosts.filter((p) => p.mixKind === 'album');
    if (section !== 'albums' || rangeActive || sortCol !== 'date' || albumMixPosts.length === 0)
      return list;
    const merged: (T | { mixPost: MixSharePost; createdAt: string })[] = [
      ...list,
      ...albumMixPosts.map((p) => ({ mixPost: p, createdAt: p.createdAt })),
    ];
    const at = (x: { createdAt: string | null }) => x.createdAt ?? '';
    return merged.sort((a, b) =>
      sortDesc ? at(b).localeCompare(at(a)) : at(a).localeCompare(at(b)),
    );
  }

  const filtered = useMemo(() => {
    const rangeActive = range[0] !== FULL_RANGE[0] || range[1] !== FULL_RANGE[1];
    const base = items.filter((i) => {
      const bucket = kindOf(i);
      // Songs never list here (their bucket matches no section).
      if (bucket !== section) return false;
      if (rangeActive) {
        const s = effectiveScore(i);
        // An unscored row has no place on a score range — narrowing the range
        // is an explicit "show me things in this band".
        if (s == null || s < range[0] || s > range[1]) return false;
      }
      return true;
    });
    const dir = sortDesc ? -1 : 1;
    return base.sort((a, b) => {
      let cmp = 0;
      if (sortCol === 'title') cmp = a.title.localeCompare(b.title);
      else if (sortCol === 'artist') cmp = a.artistLine.localeCompare(b.artistLine);
      else if (sortCol === 'type') cmp = kindOf(a).localeCompare(kindOf(b));
      else if (sortCol === 'score')
        cmp = (effectiveScore(a) ?? -1) - (effectiveScore(b) ?? -1);
      else cmp = (a.createdAt ?? '').localeCompare(b.createdAt ?? '');
      return cmp * dir;
    });
  }, [items, section, range, sortCol, sortDesc]);

  /** Follow / Request, or unfollow / withdraw the request. A follow on a
   *  private account is turned into a request by a DB trigger. Following
   *  changes what's visible, so the profile reloads afterwards. */
  async function toggleFollow() {
    if (!supabase || !myId || !targetId) return;
    if (followState === 'none') {
      setFollowState(isPrivate ? 'requested' : 'following');
      await supabase.from('follows').insert({ follower_id: myId, following_id: targetId });
    } else {
      setFollowState('none');
      await Promise.all([
        supabase.from('follows').delete().eq('follower_id', myId).eq('following_id', targetId),
        supabase.from('follow_requests').delete().eq('requester_id', myId).eq('target_id', targetId),
      ]);
    }
    load();
  }

  async function toggleNotifyPosts() {
    if (!supabase || !myId || !targetId) return;
    const next = !notifyPosts;
    setNotifyPosts(next);
    const { error } = next
      ? await supabase.from('activity_subscriptions').insert({ subscriber_id: myId, target_id: targetId })
      : await supabase
          .from('activity_subscriptions')
          .delete()
          .eq('subscriber_id', myId)
          .eq('target_id', targetId);
    if (error) setNotifyPosts(!next);
  }

  function onFollowClick() {
    if (followState === 'following' && isPrivate) setConfirmUnfollow(true);
    else toggleFollow();
  }

  async function toggleBlock() {
    if (!supabase || !myId || !targetId) return;
    if (isBlocked) {
      setIsBlocked(false);
      await supabase
        .from('blocked_users')
        .delete()
        .eq('blocker_id', myId)
        .eq('blocked_id', targetId);
    } else {
      setIsBlocked(true);
      await supabase
        .from('blocked_users')
        .insert({ blocker_id: myId, blocked_id: targetId });
    }
  }

  async function deleteRating(item: ProfileRatingItem) {
    if (!supabase || !myId) return;
    setItems((prev) => prev.filter((i) => i.key !== item.key));
    // The "Rated" count is albums only (20261011000001).
    if (!item.isSong) setRatedTotal((n) => (n == null ? n : Math.max(0, n - 1)));
    if (item.isSong && item.recordingId) {
      await supabase
        .from('track_ratings')
        .delete()
        .eq('user_id', myId)
        .eq('recording_id', item.recordingId);
    } else {
      await supabase.from('ratings').delete().eq('id', item.ratingId);
    }
  }

  // Posts mode only exists on your own profile, so only fetch there.
  useEffect(() => {
    if (!isSelf || !myId || displayMode !== 'posts') return;
    let cancelled = false;
    (async () => {
      const { data, error } = await loadMixShares({ userIds: [myId], limit: 30 });
      if (cancelled) return;
      if (error || !data) {
        if (error) console.error('[profile] mix posts failed:', error.message);
        return;
      }
      setMixPosts(data);
      const social = await loadMixShareSocial(data.map((p) => p.id), myId);
      if (!cancelled) setMixPostSocial(social);
    })();
    return () => {
      cancelled = true;
    };
  }, [isSelf, myId, displayMode]);

  async function toggleMixPostLike(post: MixSharePost) {
    if (!myId) return;
    const wasLiked = mixPostSocial.liked.has(post.id);
    const flip = (like: boolean) =>
      setMixPostSocial((prev) => {
        const liked = new Set(prev.liked);
        if (like) liked.add(post.id);
        else liked.delete(post.id);
        return {
          ...prev,
          liked,
          likes: { ...prev.likes, [post.id]: Math.max(0, (prev.likes[post.id] ?? 0) + (like ? 1 : -1)) },
        };
      });
    flip(!wasLiked);
    const { error } = await setMixShareLike(myId, post.id, !wasLiked);
    if (error) flip(wasLiked);
  }

  async function deleteMixPost(post: MixSharePost) {
    if (!supabase) return;
    setMixPosts((prev) => prev.filter((p) => p.id !== post.id));
    const { error } = await supabase.from('mix_shares').delete().eq('id', post.id);
    if (error) {
      console.error('[profile] delete mix post failed:', error.message);
      setMixPosts((prev) => [...prev, post]);
    }
  }

  async function toggleLike(ratingId: string) {
    if (!supabase) return;
    if (!requireAuth() || !myId) return;
    const wasLiked = likedIds.has(ratingId);
    setLikedIds((prev) => {
      const next = new Set(prev);
      if (wasLiked) next.delete(ratingId);
      else next.add(ratingId);
      return next;
    });
    setLikeCounts((prev) => ({
      ...prev,
      [ratingId]: Math.max(0, (prev[ratingId] ?? 0) + (wasLiked ? -1 : 1)),
    }));
    if (wasLiked) {
      await supabase
        .from('rating_likes')
        .delete()
        .eq('user_id', myId)
        .eq('rating_id', ratingId);
    } else {
      await supabase.from('rating_likes').insert({ user_id: myId, rating_id: ratingId });
    }
  }

  if (notFound) {
    return (
      <div className="py-32 text-center text-muted text-[15px]">{t('sj.profile.notFound')}</div>
    );
  }

  // A private account the visitor can't see has no tabs below the header, so
  // there is nothing for a late badge to push: show it as soon as it loads.
  if (loading || (canView && targetId && !extrasReady)) {
    // Same column, width and block heights as the real page below, so the
    // swap from skeleton to profile doesn't move anything.
    return (
      <div className="mx-auto max-w-3xl px-4 md:px-6 py-7">
        <div className="flex items-center gap-6">
          <Skeleton className="h-[76px] w-[76px] shrink-0 rounded-full bg-surface" />
          <div className="flex-1 flex items-center gap-2">
            {Array.from({ length: 3 }, (_, i) => (
              <div key={i} className="flex-1 flex flex-col items-center justify-center gap-1.5 h-[43px]">
                <SkeletonLine w="w-8" h="h-[18px]" />
                <SkeletonLine w="w-12" h="h-2.5" />
              </div>
            ))}
          </div>
        </div>
        <div className="mt-4 space-y-2">
          <SkeletonLine w="w-32" h="h-4" />
          <SkeletonLine w="w-24" h="h-2.5" />
        </div>
        <div className="mt-6 border-b border-divider h-[45px] flex items-center">
          <SkeletonLine w="w-full" h="h-4" />
        </div>
        <SkeletonRows className="mt-4" count={6} />
      </div>
    );
  }

  const handle = display?.username ?? '';
  // Everything the user saves lives in Mixes now — the separate "Library"
  // (saved-to-listen-later) tab was removed and unified into Mix.
  const tabs: { key: ProfileTab; icon: typeof LayoutGrid; label: string }[] = [
    { key: 'rated', icon: LayoutGrid, label: t('sj.profile.rated') },
    { key: 'lists', icon: ListMusic, label: t('sj.profile.mixes') },
    { key: 'stats', icon: BarChart3, label: t('sj.profile.stats') },
  ];

  return (
    <div className="mx-auto max-w-3xl px-4 md:px-6 py-7">
      {/* Header */}
      <div className="flex items-center gap-6">
        <Avatar url={display?.avatarUrl} size={76} />
        <div className="flex-1 flex items-center gap-2">
          <StatCell value={ratedTotal ?? items.length} label={t('sj.profile.ratedStat')} />
          {/* A private account's lists stay closed to non-followers. */}
          <button onClick={() => setFollowModal('following')} disabled={!canView} className="flex-1">
            <StatCell value={followingCount} label={t('sj.profile.following')} />
          </button>
          <button onClick={() => setFollowModal('followers')} disabled={!canView} className="flex-1">
            <StatCell value={followerCount} label={t('sj.profile.followers')} />
          </button>
        </div>
        {isSelf && (
          <Link
            href="/settings"
            aria-label={t('sj.nav.settings')}
            className="p-2 rounded-lg text-ink hover:bg-surface transition self-start"
          >
            <Settings size={18} />
          </Link>
        )}
      </div>

      {/* Name / bio / actions */}
      <div className="mt-4">
        {/* The handle is the identity — the display name is a freeform label,
            so it reads as the secondary line (see also FollowListModal). */}
        <div className="flex items-center gap-2">
          <p className="text-[16px] font-semibold text-ink">@{handle}</p>
          <ProfileBadges
            profile={badgeFields}
            isSelf={isSelf}
            userId={myId ?? null}
            onFeaturedChange={(featured_badge) => setBadgeFields((p) => (p ? { ...p, featured_badge } : p))}
          />
        </div>
        {display?.displayName && (
          <p className="text-[13px] text-muted">{display.displayName}</p>
        )}
        {canView && display?.bio && <ProfileBio text={display.bio} />}
        {canView && display && <ProfileLinks links={display.socialLinks} />}
        {founding && (
          <div className="mt-3">
            <FoundingLineage
              member={founding.member}
              inviter={founding.inviter}
              invitees={invitees}
              totalInvitees={inviteesTotal}
              onLoadMore={loadMoreInvitees}
              isSelf={isSelf}
              onToggleTeamTag={async (visible) => {
                const ok = await setTeamTagVisibility(visible);
                if (ok) setFounding((f) => (f ? { ...f, member: { ...f.member, show_team_tag: visible } } : f));
              }}
            />
          </div>
        )}
        {!isSelf && myId && myId !== targetId && (
          <div className="mt-3 flex items-center gap-2">
            {isBlocked ? (
              <button
                onClick={toggleBlock}
                className="px-6 py-2 rounded-full bg-red-500/80 text-white text-[13.5px] font-semibold hover:opacity-90 transition"
              >
                {t('sj.profile.unblock')}
              </button>
            ) : (
              <button
                onClick={onFollowClick}
                className={`px-6 py-2 rounded-full text-[13.5px] font-semibold transition ${
                  followState !== 'none'
                    ? 'bg-divider/50 text-ink'
                    : 'bg-accent text-white hover:opacity-90'
                }`}
              >
                {followState === 'following'
                  ? t('sj.common.followingBtn')
                  : followState === 'requested'
                    ? t('sj.common.requestedBtn')
                    : followsYou
                      ? t('sj.common.followBackBtn')
                      : isPrivate
                        ? t('sj.common.requestBtn')
                        : t('sj.common.followBtn')}
              </button>
            )}
            {!isBlocked && followState === 'following' && (
              <button
                onClick={toggleNotifyPosts}
                aria-pressed={notifyPosts}
                aria-label={notifyPosts ? t('sj.profile.notifyPostsOff') : t('sj.profile.notifyPostsOn')}
                title={notifyPosts ? t('sj.profile.notifyPostsOff') : t('sj.profile.notifyPostsOn')}
                className={`w-9 h-9 rounded-full flex items-center justify-center transition ${
                  notifyPosts ? 'bg-accent text-white hover:opacity-90' : 'bg-divider/50 text-ink'
                }`}
              >
                {notifyPosts ? <BellRing size={16} /> : <Bell size={16} />}
              </button>
            )}
          </div>
        )}
      </div>

      {!canView && (
        <div className="mt-6 border-t border-divider py-14 flex flex-col items-center text-center gap-2">
          <Lock size={28} className="text-muted" />
          <p className="text-[15px] font-semibold text-ink">{t('sj.profile.privateTitle')}</p>
          <p className="text-[13px] text-muted max-w-xs">
            {followState === 'requested' ? t('sj.profile.privateRequestedBody') : t('sj.profile.privateBody')}
          </p>
        </div>
      )}

      {canView && (
      <>
      {/* Tabs */}
      <div role="tablist" className="flex border-b border-divider mt-6">
        {tabs.map(({ key, icon: Icon, label }) => (
          <button
            key={key}
            role="tab"
            aria-selected={tab === key}
            onClick={() => setTab(key)}
            aria-label={label}
            className={`flex-1 flex items-center justify-center gap-2 py-3 border-b-2 -mb-px transition outline-none focus-visible:ring-2 focus-visible:ring-accent/50 ${
              tab === key
                ? 'border-accent text-ink'
                : 'border-transparent text-muted hover:text-ink'
            }`}
          >
            <Icon size={18} />
            <span className="hidden sm:inline text-[12.5px] font-semibold">{label}</span>
          </button>
        ))}
      </div>

      {/* ── Rated tab ── */}
      {tab === 'rated' && (
        <div className="mt-3">
          {items.every((i) => i.isSong) ? (
            <Empty label={t('sj.profile.noRatings')} />
          ) : (
            <>
              <RatedSectionTabs
                section={section}
                onSection={setSection}
                counts={kindCounts}
              />
              <div className="mt-2.5 flex items-center gap-2 flex-wrap">
                {isSelf && (
                  <span className="flex gap-0.5 order-last sm:order-none">
                    <button
                      onClick={() => setDisplayMode('list')}
                      aria-label={t('sj.profile.listView')}
                      className={`p-1.5 rounded-md transition ${
                        displayMode === 'list' ? 'bg-accent/10 text-accent' : 'text-muted'
                      }`}
                    >
                      <ListIcon size={15} />
                    </button>
                    <button
                      onClick={() => setDisplayMode('posts')}
                      aria-label={t('sj.profile.postView')}
                      className={`p-1.5 rounded-md transition ${
                        displayMode === 'posts' ? 'bg-accent/10 text-accent' : 'text-muted'
                      }`}
                    >
                      <Newspaper size={15} />
                    </button>
                  </span>
                )}
                {/* Filters apply to both modes — they describe *which* ratings
                    you're looking at, not how they're drawn. */}
                <span className="flex-1 min-w-0">
                  <RatedFilterBar
                    range={range}
                    onRange={setRange}
                    sortCol={sortCol}
                    sortDesc={sortDesc}
                    onSort={(c, d) => {
                      setSortCol(c);
                      setSortDesc(d);
                    }}
                  />
                </span>
              </div>

              {filtered.length === 0 ? (
                <Empty label={t('sj.profile.noneOfType')} />
              ) : displayMode === 'posts' && isSelf ? (
                <div className="mt-3 flex flex-col gap-2.5">
                  {withMixPosts(filtered).map((item) =>
                    'mixPost' in item ? (
                      <MixPostCard
                        key={`mix:${item.mixPost.id}`}
                        post={item.mixPost}
                        currentUserId={myId ?? null}
                        isLiked={mixPostSocial.liked.has(item.mixPost.id)}
                        likesCount={mixPostSocial.likes[item.mixPost.id] ?? 0}
                        commentsCount={mixPostSocial.comments[item.mixPost.id] ?? 0}
                        onLike={() => toggleMixPostLike(item.mixPost)}
                        onDelete={() => deleteMixPost(item.mixPost)}
                      />
                    ) : (
                      <ProfilePostCard
                        key={item.key}
                        item={item}
                        userId={myId!}
                        likesCount={likeCounts[item.ratingId] ?? 0}
                        commentsCount={commentCounts[item.ratingId] ?? 0}
                        isLiked={likedIds.has(item.ratingId)}
                        onLike={() => toggleLike(item.ratingId)}
                        onDelete={() => requestDeleteRating(item)}
                        onEdit={() => setEditingRating(item)}
                      />
                    ),
                  )}
                </div>
              ) : (
                <ProfileRatedList
                  items={filtered}
                  showScores={isSelf}
                  sortCol={sortCol}
                  sortDesc={sortDesc}
                  onSort={(c, d) => {
                    setSortCol(c);
                    setSortDesc(d);
                  }}
                  onDelete={isSelf ? (item) => requestDeleteRating(item) : undefined}
                  onEdit={isSelf ? (item) => setEditingRating(item) : undefined}
                  canExport={isSelf}
                />
              )}
            </>
          )}
        </div>
      )}

      {/* ── Mix tab ── */}
      {tab === 'lists' && targetId && <MixLibrary userId={targetId} isSelf={isSelf} />}

      {/* ── Stats tab ── */}
      {tab === 'stats' && <ProfileStats items={items} />}
      </>
      )}

      {/* Unfollowing a private account locks it again */}
      <Modal
        open={confirmUnfollow}
        onClose={() => setConfirmUnfollow(false)}
        title={t('sj.profile.unfollowPrivateTitle').replace('{handle}', handle)}
        maxWidth="max-w-sm"
      >
        <div className="px-5 pb-5">
          <p className="text-[13.5px] text-muted">{t('sj.profile.unfollowPrivateBody')}</p>
          <div className="flex justify-end gap-2 mt-4">
            <button
              onClick={() => setConfirmUnfollow(false)}
              className="px-4 py-2 rounded-[10px] text-[13.5px] font-medium text-muted hover:text-ink transition"
            >
              {t('sj.common.cancel')}
            </button>
            <button
              onClick={() => {
                setConfirmUnfollow(false);
                toggleFollow();
              }}
              className="px-4 py-2 rounded-[10px] bg-red-500 text-white text-[13.5px] font-semibold hover:opacity-90 transition"
            >
              {t('sj.profile.unfollow')}
            </button>
          </div>
        </div>
      </Modal>

      {/* Follow list modal */}
      {followModal && targetId && (
        <FollowListModal
          open
          onClose={() => setFollowModal(null)}
          userId={targetId}
          initialTab={followModal}
        />
      )}

      {/* Delete confirm */}
      <ProfileRatingEditor
        item={editingRating}
        step={myProfile?.manual_rating_step ?? 0.5}
        onClose={() => setEditingRating(null)}
        onChange={(updated) => {
          setEditingRating(updated);
          setItems((prev) => prev.map((item) => item.key === updated.key ? updated : item));
        }}
        onDelete={requestDeleteRating}
      />
      <Modal
        open={pendingDelete != null}
        onClose={() => {
          setPendingDelete(null);
          setSkipDeleteConfirmChecked(false);
        }}
        title={t('sj.profile.deleteRatingTitle')}
        maxWidth="max-w-sm"
      >
        <div className="px-5 pb-5">
          <p className="text-[13.5px] text-muted">{t('sj.profile.deleteRatingDesc')}</p>
          <label className="mt-3 flex items-center gap-2 text-[12.5px] text-muted cursor-pointer select-none">
            <input
              type="checkbox"
              checked={skipDeleteConfirmChecked}
              onChange={(e) => setSkipDeleteConfirmChecked(e.target.checked)}
              className="rounded border-divider accent-red-500"
            />
            {t('sj.profile.deleteRatingDontAskAgain')}
          </label>
          <div className="flex justify-end gap-2 mt-4">
            <button
              onClick={() => {
                setPendingDelete(null);
                setSkipDeleteConfirmChecked(false);
              }}
              className="px-4 py-2 rounded-[10px] text-[13.5px] font-medium text-muted hover:text-ink transition"
            >
              {t('sj.common.cancel')}
            </button>
            <button
              onClick={() => {
                if (pendingDelete) deleteRating(pendingDelete);
                if (skipDeleteConfirmChecked) localStorage.setItem(SKIP_DELETE_CONFIRM_KEY, '1');
                setPendingDelete(null);
                setSkipDeleteConfirmChecked(false);
              }}
              className="px-4 py-2 rounded-[10px] bg-red-500 text-white text-[13.5px] font-semibold hover:opacity-90 transition"
            >
              {t('sj.common.delete')}
            </button>
          </div>
        </div>
      </Modal>
    </div>
  );
}

// ── Sub-components ──────────────────────────────────────────────────────────

function StatCell({ value, label }: { value: number; label: string }) {
  return (
    <span className="flex-1 flex flex-col items-center">
      <span className="text-[18px] font-bold text-ink tabular-nums">{value}</span>
      <span className="text-[10.5px] text-muted">{label}</span>
    </span>
  );
}

function Empty({ label }: { label: string }) {
  return <p className="py-16 text-center text-[14px] text-muted">{label}</p>;
}

// ── Mixes (Lists tab) ───────────────────────────────────────────────────────

function MixLibrary({ userId, isSelf }: { userId: string; isSelf: boolean }) {
  const { t } = useLanguage();
  const { refresh: refreshMixTargets, defaultMixName } = useMixTarget();
  const mixName = useMixName();
  const [mixes, setMixes] = useState<MixRow[]>([]);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [loading, setLoading] = useState(true);
  const [showCreate, setShowCreate] = useState(false);
  const [name, setName] = useState('');
  const [isPublic, setIsPublic] = useState(false);
  const [kind, setKind] = useState<MixKind>('album');
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    if (!supabase) return;
    let q = supabase
      .from('mixes')
      .select('*')
      .eq('user_id', userId)
      .order('is_default', { ascending: false })
      .order('created_at', { ascending: true });
    if (!isSelf) q = q.eq('is_public', true);
    const { data } = await q;
    const loaded = (data as MixRow[] | null) ?? [];
    setMixes(loaded);
    if (loaded.length > 0) {
      // Albums and songs both count as items (songs live in mix_song_items).
      const ids = loaded.map((m) => m.id);
      const [{ data: itemRows }, { data: songRows }] = await Promise.all([
        supabase.from('mix_items').select('mix_id').in('mix_id', ids),
        supabase.from('mix_song_items').select('mix_id').in('mix_id', ids),
      ]);
      const c: Record<string, number> = {};
      for (const r of [
        ...((itemRows as { mix_id: string }[] | null) ?? []),
        ...((songRows as { mix_id: string }[] | null) ?? []),
      ]) {
        c[r.mix_id] = (c[r.mix_id] ?? 0) + 1;
      }
      setCounts(c);
    }
    setLoading(false);
  }, [userId, isSelf]);

  useEffect(() => {
    load();
  }, [load]);

  async function create() {
    if (!supabase) return;
    setSaving(true);
    // A blank name gets the same default as the dock ("New Mix", "New Mix 2"…).
    await supabase.from('mixes').insert({
      user_id: userId,
      name: name.trim() || defaultMixName || t('sj.mix.newMix'),
      is_public: isPublic,
      is_default: false,
      kind,
    });
    setSaving(false);
    setShowCreate(false);
    setName('');
    setIsPublic(false);
    setKind('album');
    load();
    // The save dropdown's mix list is cached app-wide — let it see the new mix.
    void refreshMixTargets();
  }

  // Right-click on a mix row — same "open in new tab" the rated rows have.
  const { onContextMenu: onMixContextMenu, menu: mixContextMenu } =
    useContextMenuFor<MixRow>((mix) => [
      {
        key: 'open-new-tab',
        label: t('sj.context.openNewTab'),
        icon: <ExternalLink size={15} />,
        onSelect: () => openInNewTab(`/mix/${mix.id}`),
      },
    ]);

  if (loading) return <SkeletonRows className="mt-4" count={4} />;

  return (
    <div className="mt-3">
      {mixContextMenu}
      {isSelf && (
        <button
          onClick={() => setShowCreate(true)}
          className="flex items-center gap-2 px-1 py-3 text-[13.5px] font-semibold text-accent hover:opacity-80 transition"
        >
          <Plus size={15} />
          {t('sj.mix.create')}
        </button>
      )}
      {mixes.length === 0 ? (
        <Empty label={t('sj.mix.none')} />
      ) : (
        <ul className="divide-y divide-divider">
          {mixes.map((mix) => (
            <li key={mix.id} onContextMenu={(e) => onMixContextMenu(e, mix)}>
              <Link
                href={`/mix/${mix.id}`}
                className="flex items-center gap-3.5 py-3 px-1 hover:bg-surface/60 rounded-lg transition"
              >
                <span className="flex w-[52px] h-[52px] rounded-[10px] bg-accent/[0.12] items-center justify-center shrink-0">
                  {mix.is_default ? (
                    <Clock size={19} className="text-accent" />
                  ) : (
                    <ListMusic size={19} className="text-accent" />
                  )}
                </span>
                <span className="flex-1 min-w-0">
                  <span className="block text-[14.5px] font-semibold text-ink truncate">
                    {mixName(mix)}
                  </span>
                  <span className="flex items-center gap-1.5 text-[12px] text-muted">
                    {(mix.kind ?? 'album') === 'song' ? t('sj.mix.kindSongMix') : t('sj.mix.kindAlbumMix')}
                    <span className="text-divider">·</span>
                    {(counts[mix.id] ?? 0) === 1
                      ? t('sj.mix.oneItem')
                      : t('sj.mix.nItems').replace('{n}', String(counts[mix.id] ?? 0))}
                    {mix.is_public && (
                      <>
                        <span className="text-divider">·</span>
                        <Globe size={10} />
                        {t('sj.mix.public')}
                      </>
                    )}
                  </span>
                </span>
                <ChevronRight size={13} className="text-divider" />
              </Link>
            </li>
          ))}
        </ul>
      )}

      <Modal
        open={showCreate}
        onClose={() => setShowCreate(false)}
        title={t('sj.mix.newMix')}
        maxWidth="max-w-sm"
      >
        <div className="px-5 pb-5 pt-2">
          <MixKindPicker value={kind} onChange={setKind} className="mb-3" />
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={100}
            placeholder={defaultMixName || t('sj.mix.namePlaceholder')}
            aria-label={t('sj.mix.namePlaceholder')}
            className="w-full px-3.5 py-2.5 rounded-[10px] bg-surface border border-divider text-[14px] text-ink placeholder-placeholder outline-none focus:border-accent/60 transition"
          />
          <label className="flex items-center justify-between mt-4 cursor-pointer">
            <span className="text-[14px] text-ink">{t('sj.mix.public')}</span>
            <input
              type="checkbox"
              checked={isPublic}
              onChange={(e) => setIsPublic(e.target.checked)}
              className="w-4 h-4 accent-[#2979B7]"
            />
          </label>
          <p className="mt-1.5 text-[12px] text-muted">
            {isPublic ? t('sj.mix.publicDesc') : t('sj.mix.privateDesc')}
          </p>
          <div className="flex justify-end gap-2 mt-5">
            <button
              onClick={() => setShowCreate(false)}
              className="px-4 py-2 rounded-[10px] text-[13.5px] font-medium text-muted hover:text-ink transition"
            >
              {t('sj.common.cancel')}
            </button>
            <button
              onClick={create}
              disabled={saving}
              className="px-4 py-2 rounded-[10px] bg-accent text-white text-[13.5px] font-semibold hover:opacity-90 disabled:opacity-50 transition"
            >
              {t('sj.mix.createBtn')}
            </button>
          </div>
        </div>
      </Modal>
    </div>
  );
}

// ── Follow list modal ───────────────────────────────────────────────────────

function FollowListModal({
  open,
  onClose,
  userId,
  initialTab,
}: {
  open: boolean;
  onClose: () => void;
  userId: string;
  initialTab: 'following' | 'followers';
}) {
  const { t } = useLanguage();
  const [tab, setTab] = useState(initialTab);
  const [following, setFollowing] = useState<any[]>([]);
  const [followers, setFollowers] = useState<any[]>([]);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!open || !supabase) return;
    let cancelled = false;
    (async () => {
      async function loadList(mode: 'following' | 'followers') {
        const col = mode === 'following' ? 'following_id' : 'follower_id';
        const filter = mode === 'following' ? 'follower_id' : 'following_id';
        const { data: rows } = await supabase!
          .from('follows')
          .select(col)
          .eq(filter, userId);
        const ids = ((rows as any[] | null) ?? []).map((r) => r[col]);
        if (ids.length === 0) return [];
        const { data: profiles } = await supabase!
          .from('profiles')
          .select('id, username, display_name, avatar_url')
          .in('id', ids);
        return (profiles as any[] | null) ?? [];
      }
      const [f, r] = await Promise.all([loadList('following'), loadList('followers')]);
      if (!cancelled) {
        setFollowing(f);
        setFollowers(r);
        setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, userId]);

  const list = (tab === 'following' ? following : followers).filter((p) => {
    if (!query) return true;
    const q = query.toLowerCase();
    return (
      p.username?.toLowerCase().includes(q) || p.display_name?.toLowerCase().includes(q)
    );
  });

  return (
    <Modal open={open} onClose={onClose} maxWidth="max-w-md">
      <div className="px-4 pb-4">
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t('sj.common.search')}
          className="w-full px-3.5 py-2 rounded-[10px] bg-divider/25 text-[14px] text-ink placeholder-placeholder outline-none"
        />
        <div className="flex mt-2 border-b border-divider">
          {(['following', 'followers'] as const).map((m) => (
            <button
              key={m}
              onClick={() => setTab(m)}
              className={`flex-1 py-2.5 text-[13.5px] border-b-2 -mb-px transition ${
                tab === m
                  ? 'border-accent text-ink font-semibold'
                  : 'border-transparent text-muted'
              }`}
            >
              {m === 'following' ? t('sj.profile.following') : t('sj.profile.followers')}{' '}
              {(m === 'following' ? following : followers).length > 0 && (
                <span className="text-accent text-[11px] font-semibold">
                  {(m === 'following' ? following : followers).length}
                </span>
              )}
            </button>
          ))}
        </div>
        {loading ? (
          <SkeletonRows className="py-4" count={4} />
        ) : list.length === 0 ? (
          <p className="py-10 text-center text-[13px] text-muted">
            {tab === 'following' ? t('sj.profile.noneFollowing') : t('sj.profile.noFollowers')}
          </p>
        ) : (
          <ul className="divide-y divide-divider max-h-80 overflow-y-auto">
            {list.map((p) => (
              <li key={p.id}>
                <Link
                  href={`/profile/${p.username ?? ''}`}
                  onClick={onClose}
                  className="flex items-center gap-3 py-2.5 hover:bg-surface/60 rounded-lg px-1 transition"
                >
                  <Avatar url={p.avatar_url} size={40} />
                  <span className="min-w-0">
                    <span className="block text-[13.5px] font-semibold text-ink truncate">
                      @{p.username ?? p.display_name ?? '—'}
                    </span>
                    {p.username && p.display_name && (
                      <span className="block text-[12.5px] text-muted truncate">
                        {p.display_name}
                      </span>
                    )}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Modal>
  );
}
