'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { X } from 'lucide-react';
import Cover from './Cover';
import AlbumRateButton from './AlbumRateButton';
import { useLanguage } from '../../lib/i18n';
import { displayName } from '../../lib/sj/display';
import type { IfYouLikeModule, ModuleAlbum, RateLaterItem } from '../../lib/feed/modules';
import type { SJRelease } from '../../lib/sj/data';

/**
 * The personal cards slotted between Home's Explore reviews (data:
 * lib/feed/modules.ts via /api/feed/home/modules). Both look like FeedCard's
 * shell so the feed reads as one list.
 *
 * Dismissal is per device (localStorage, best effort): × hides that card type
 * for HIDE_DAYS; "Not yet" on Listened yet? snoozes that album for SNOOZE_DAYS
 * and moves to the next one. Storage failing (private mode) just means the
 * card comes back next visit.
 */

const HIDE_KEY = 'sj-home-modules-hidden';
const SNOOZE_KEY = 'sj-home-ratelater-snooze';
const HIDE_DAYS = 7;
const SNOOZE_DAYS = 21;
const DAY = 86400_000;

export type ModuleKind = 'ifYouLike' | 'rateLater';

function readMap(key: string): Record<string, number> {
  try {
    const raw = window.localStorage.getItem(key);
    const v = raw ? JSON.parse(raw) : {};
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

function writeUntil(key: string, id: string, days: number) {
  try {
    const now = Date.now();
    // Drop expired entries while we're here so the map can't grow forever.
    const next = Object.fromEntries(Object.entries(readMap(key)).filter(([, until]) => until > now));
    next[id] = now + days * DAY;
    window.localStorage.setItem(key, JSON.stringify(next));
  } catch {
    /* storage unavailable: dismissal lasts this page view only */
  }
}

export function isModuleHidden(kind: ModuleKind): boolean {
  return (readMap(HIDE_KEY)[kind] ?? 0) > Date.now();
}

export function hideModule(kind: ModuleKind) {
  writeUntil(HIDE_KEY, kind, HIDE_DAYS);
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

export function IfYouLikeCard({ data, onHide }: { data: IfYouLikeModule; onHide: () => void }) {
  const { t } = useLanguage();
  const { seed, albums } = data;
  return (
    <Shell label={t('sj.home.ifYouLikeLabel')} onHide={onHide}>
      <Link href={`/album/${seed.id}`} className="flex items-center gap-2.5 px-3.5 pb-1 group">
        <Cover url={seed.coverUrl} className="w-10 h-10" rounded="rounded-md" />
        <div className="min-w-0">
          <p className="text-[14px] font-bold text-ink truncate group-hover:underline">
            {displayName(seed.title, seed.titleNative)}
            <span className="font-medium text-muted"> · {displayName(seed.artist, seed.artistNative)}</span>
          </p>
          <p className="text-[12.5px] text-muted truncate">
            {t('sj.home.ifYouLikeSeed').replace('{score}', seed.score.toFixed(1))} · {t('sj.home.ifYouLikeSub')}
          </p>
        </div>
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

export function RateLaterCard({ items, onHide }: { items: RateLaterItem[]; onHide: () => void }) {
  const { t } = useLanguage();
  const [snoozed, setSnoozed] = useState<Set<string>>(new Set());
  const [ratedId, setRatedId] = useState<string | null>(null);
  // Read snoozes after mount (localStorage is client-only).
  useEffect(() => {
    const now = Date.now();
    setSnoozed(new Set(Object.entries(readMap(SNOOZE_KEY)).filter(([, until]) => until > now).map(([id]) => id)));
  }, []);

  const current = useMemo(
    () => items.find((i) => i.album.id === ratedId) ?? items.find((i) => !snoozed.has(i.album.id)),
    [items, snoozed, ratedId],
  );
  if (!current) return null;

  const { album } = current;
  const days = Math.max(1, Math.floor((Date.now() - new Date(current.addedAt).getTime()) / DAY));
  const rated = ratedId === album.id;

  function notYet() {
    writeUntil(SNOOZE_KEY, album.id, SNOOZE_DAYS);
    setSnoozed((s) => new Set(s).add(album.id));
  }

  return (
    <Shell label={t('sj.home.rateLaterLabel')} onHide={onHide}>
      <div className="flex items-center gap-3.5 px-3.5 pb-2">
        <Link href={`/album/${album.id}`} className="shrink-0">
          <Cover url={album.coverUrl} className="w-16 h-16" rounded="rounded-lg" />
        </Link>
        <Link href={`/album/${album.id}`} className="flex-1 min-w-0 group">
          <p className="text-[15px] font-bold text-ink truncate group-hover:underline">{displayName(album.title, album.titleNative)}</p>
          <p className="text-[13px] text-muted truncate">{displayName(album.artist, album.artistNative)}</p>
          <p className="text-[12px] text-muted truncate">{t('sj.home.rateLaterAdded').replace('{n}', String(days))}</p>
        </Link>
        <AlbumRateButton
          release={toRelease(album)}
          size={40}
          onScoreChange={(s) => setRatedId(s == null ? null : album.id)}
        />
      </div>
      <div className="flex items-center justify-between px-3.5 pb-3 text-[12.5px]">
        <span className={rated ? 'text-accent font-semibold' : 'text-muted'}>
          {rated ? t('sj.home.rateLaterDone') : t('sj.home.rateLaterHint')}
        </span>
        {!rated && (
          <button onClick={notYet} className="text-muted hover:text-ink font-medium">
            {t('sj.home.rateLaterNotYet')}
          </button>
        )}
      </div>
    </Shell>
  );
}
