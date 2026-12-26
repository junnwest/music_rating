/**
 * Albums this device opened recently (localStorage, best effort). Home's
 * "Listened yet?" card falls back to these when the viewer's Listen Later has
 * nothing due (components/sj/HomeModules.tsx). Nothing about album opens is
 * stored server-side, so this is per device by design.
 */
import type { SJRelease } from './data';

const KEY = 'sj-recent-albums';
const MAX = 30;

export interface OpenedAlbum {
  album: SJRelease;
  /** ms since epoch of the latest open. */
  at: number;
}

export function readRecentlyOpened(): OpenedAlbum[] {
  try {
    const raw = window.localStorage.getItem(KEY);
    const v = raw ? JSON.parse(raw) : [];
    return Array.isArray(v)
      ? v.filter((e): e is OpenedAlbum => !!e && typeof e.at === 'number' && typeof e.album?.id === 'string')
      : [];
  } catch {
    return [];
  }
}

/** Newest first, one entry per album, capped at MAX. */
export function recordAlbumOpen(album: SJRelease, now = Date.now()) {
  try {
    const next = [{ album, at: now }, ...readRecentlyOpened().filter((e) => e.album.id !== album.id)].slice(0, MAX);
    window.localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    /* storage unavailable: nothing to fall back to */
  }
}
