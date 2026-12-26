'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { X } from 'lucide-react';
import Cover from './Cover';
import AlbumRateButton from './AlbumRateButton';
import { useLanguage } from '../../lib/i18n';
import { displayName } from '../../lib/sj/display';
import type { HomeModules, IfYouLikeModule, ModuleAlbum } from '../../lib/feed/modules';
import type { SJRelease } from '../../lib/sj/data';
import { useRatings } from './RatingsStore';
import { readRecentlyOpened } from '../../lib/sj/recentlyOpened';
import { cardSlots, interleave } from '../../lib/feed/cardPlacement';

/**
 * The personal cards slotted between Home's Explore reviews (data:
 * lib/feed/modules.ts via /api/feed/home/modules), in FeedCard's shell so the
 * feed reads as one list. Several of each kind, alternating, at spacing rolled
 * per visit (lib/feed/cardPlacement.ts).
 *
 *   Similar albums  one card per seed album the server returned.
 *   Listened yet?   one card per album: due Listen Later albums first, then
 *                   unrated albums this device opened 1 h to 30 days ago
 *                   (lib/sj/recentlyOpened.ts).
 *
 * × hides that one card on this device (localStorage, best effort): a Similar
 * card's seed for HIDE_SIMILAR_DAYS, a Listened yet? album for HIDE_ALBUM_DAYS.
 * Storage failing (private mode) just means the card comes back next visit.
 */

const HIDE_KEY = 'sj-home-cards-hidden';
const HIDE_SIMILAR_DAYS = 7;
const HIDE_ALBUM_DAYS = 21;
const DAY = 86400_000;
/** Fallback window; the minimum keeps the album just viewed from coming straight back. */
const OPENED_MIN_AGE = 3600_000;
const OPENED_MAX_AGE = 30 * DAY;
/** Listened yet? cards per visit, so they don't outnumber the posts. */
const RATE_CARDS_MAX = 4;

export type HomeCard =
  | { key: string; kind: 'similar'; data: IfYouLikeModule }
  | { key: string; kind: 'rate'; album: ModuleAlbum };

function readMap(): Record<string, number> {
  try {
    const raw = window.localStorage.getItem(HIDE_KEY);
    const v = raw ? JSON.parse(raw) : {};
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

function writeUntil(id: string, days: number) {
  try {
    const now = Date.now();
    // Drop expired entries while we're here so the map can't grow forever.
    const next = Object.fromEntries(Object.entries(readMap()).filter(([, until]) => until > now));
    next[id] = now + days * DAY;
    window.localStorage.setItem(HIDE_KEY, JSON.stringify(next));
  } catch {
    /* storage unavailable: dismissal lasts this page view only */
  }
}

/**
 * The visit's cards and where they go. `cardsAfter(i, lastIndex)` gives the
 * cards that follow post i; on a feed shorter than the first slot, the first
 * card follows the last post. `modules` null = signed out or not loaded.
 */
export function useHomeCards(modules: HomeModules | null) {
  const { ready: ratingsReady, map: ratings } = useRatings();
  const [seed] = useState(() => Math.random());
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [opened, setOpened] = useState<ModuleAlbum[]>([]);
  // Albums rated from a card this visit keep their card (showing the new score).
  const [ratedHere, setRatedHere] = useState<Set<string>>(new Set());

  // localStorage is client-only; re-read whenever fresh modules arrive.
  useEffect(() => {
    const now = Date.now();
    setHidden(new Set(Object.entries(readMap()).filter(([, until]) => until > now).map(([id]) => id)));
    setOpened(
      readRecentlyOpened()
        .filter((e) => now - e.at >= OPENED_MIN_AGE && now - e.at <= OPENED_MAX_AGE)
        .map((e) => e.album),
    );
  }, [modules]);

  const cards = useMemo<HomeCard[]>(() => {
    if (!modules) return [];
    const similar: HomeCard[] = (modules.similar ?? [])
      .map((data) => ({ key: `similar:${data.seed.id}`, kind: 'similar' as const, data }))
      .filter((c) => !hidden.has(c.key));
    // Listen Later first (the server checked those are unrated), then this
    // device's opens once the ratings store has loaded (their only unrated check).
    const saved = modules.rateLater.map((i) => i.album);
    const seen = new Set(saved.map((a) => a.id));
    const rate: HomeCard[] = [...saved, ...(ratingsReady ? opened.filter((a) => !seen.has(a.id)) : [])]
      .filter((a) => ratedHere.has(a.id) || typeof ratings.get(a.id) !== 'number')
      .map((album) => ({ key: `rate:${album.id}`, kind: 'rate' as const, album }))
      .filter((c) => !hidden.has(c.key))
      .slice(0, RATE_CARDS_MAX);
    return interleave(similar, rate, seed);
  }, [modules, hidden, opened, ratings, ratingsReady, ratedHere, seed]);

  const slots = useMemo(() => cardSlots(cards.length, seed), [cards.length, seed]);

  const cardsAfter = useCallback(
    (i: number, lastIndex: number): HomeCard[] =>
      cards.filter((_, k) => slots[k] === i || (k === 0 && slots[0] > lastIndex && i === lastIndex)),
    [cards, slots],
  );

  const hide = useCallback((card: HomeCard) => {
    writeUntil(card.key, card.kind === 'similar' ? HIDE_SIMILAR_DAYS : HIDE_ALBUM_DAYS);
    setHidden((prev) => new Set(prev).add(card.key));
  }, []);

  const markRated = useCallback((albumId: string) => {
    setRatedHere((prev) => new Set(prev).add(albumId));
  }, []);

  return { cards, cardsAfter, hide, markRated };
}

function toRelease(a: ModuleAlbum): SJRelease {
  return {
    id: a.id,
    title: a.title,
    artist: a.artist,
    coverUrl: a.coverUrl,
    releaseType: a.releaseType,
    releaseDate: a.releaseDate,
    titleNative: a.titleNative,
    artistNative: a.artistNative,
  };
}

function Shell({ label, onHide, children }: { label: string; onHide: () => void; children: React.ReactNode }) {
  const { t } = useLanguage();
  return (
    <section className="bg-surface rounded-2xl shadow-[0_1px_4px_rgba(0,0,0,0.05)] border border-divider/60 overflow-hidden">
      <div className="flex items-center pl-3.5 pr-1 pt-2">
        <span className="text-[12px] font-bold text-accent-deep">{label}</span>
        <button
          onClick={onHide}
          aria-label={t('sj.home.dismiss')}
          title={t('sj.home.dismiss')}
          className="ml-auto p-2 rounded-lg text-muted hover:text-ink hover:bg-page transition"
        >
          <X size={15} />
        </button>
      </div>
      {children}
    </section>
  );
}

function SimilarCard({ data, onHide }: { data: IfYouLikeModule; onHide: () => void }) {
  const { t } = useLanguage();
  const { seed, albums } = data;
  return (
    <Shell label={t('sj.home.ifYouLikeLabel')} onHide={onHide}>
      <Link href={`/album/${seed.id}`} className="flex items-center gap-2.5 px-3.5 pb-1 group">
        <Cover url={seed.coverUrl} className="w-10 h-10" rounded="rounded-md" />
        <p className="min-w-0 text-[14px] font-bold text-ink truncate group-hover:underline">
          {displayName(seed.title, seed.titleNative)}
          <span className="font-medium text-muted"> · {displayName(seed.artist, seed.artistNative)}</span>
        </p>
      </Link>
      <div className="flex gap-2.5 overflow-x-auto px-3.5 pt-2.5 pb-3.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {albums.map((a) => (
          <Link key={a.id} href={`/album/${a.id}`} className="w-[112px] shrink-0 group">
            <Cover url={a.coverUrl} className="w-[112px] h-[112px]" rounded="rounded-lg" />
            <p className="mt-1.5 text-[13px] font-bold text-ink leading-tight line-clamp-2 group-hover:underline">{a.title}</p>
            <p className="text-[12px] text-muted truncate">{a.artist}</p>
            {a.tags[0] && (
              <span className="mt-1 inline-block max-w-full truncate text-[10.5px] font-semibold text-accent-deep bg-accent-soft px-1.5 py-0.5 rounded-md">
                {a.tags[0]}
              </span>
            )}
          </Link>
        ))}
      </div>
    </Shell>
  );
}

function RateCard({ album, onHide, onRated }: { album: ModuleAlbum; onHide: () => void; onRated: () => void }) {
  const { t } = useLanguage();
  return (
    <Shell label={t('sj.home.rateLaterLabel')} onHide={onHide}>
      <div className="flex items-center gap-3.5 px-3.5 pb-3.5">
        <Link href={`/album/${album.id}`} className="shrink-0">
          <Cover url={album.coverUrl} className="w-16 h-16" rounded="rounded-lg" />
        </Link>
        <Link href={`/album/${album.id}`} className="flex-1 min-w-0 group">
          <p className="text-[15px] font-bold text-ink truncate group-hover:underline">{displayName(album.title, album.titleNative)}</p>
          <p className="text-[13px] text-muted truncate">{displayName(album.artist, album.artistNative)}</p>
        </Link>
        <AlbumRateButton release={toRelease(album)} size={40} onScoreChange={(s) => { if (s != null) onRated(); }} />
      </div>
    </Shell>
  );
}

export function HomeCardView({ card, onHide, onRated }: { card: HomeCard; onHide: () => void; onRated: (albumId: string) => void }) {
  return card.kind === 'similar' ? (
    <SimilarCard data={card.data} onHide={onHide} />
  ) : (
    <RateCard album={card.album} onHide={onHide} onRated={() => onRated(card.album.id)} />
  );
}
