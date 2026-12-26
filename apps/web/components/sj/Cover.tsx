'use client';

import { useEffect, useRef, useState } from 'react';
import { Music } from 'lucide-react';
import { thumbnailUrl } from '../../lib/sj/display';

/** CAA covers 307-redirect to archive.org and take 1.5–2.5s each; the
 * `/api/img` proxy follows the redirect server-side once and the Vercel edge
 * caches the bytes for a year — every later viewer gets an instant hit.
 * Fast CDNs (iTunes/Deezer/Spotify) stay direct. */
const isCaa = (u: string) => {
  try {
    const h = new URL(u).hostname;
    // ManiaDB is http-only (its https 403s), so it MUST be proxied or the browser blocks it as
    // mixed content — not a speed choice like CAA, a correctness one.
    return h === 'coverartarchive.org' || h === 'archive.org' || h.endsWith('.archive.org')
      || h === 'maniadb.com' || h.endsWith('.maniadb.com');
  } catch {
    return false;
  }
};

/**
 * Release cover image — the web mirror of iOS `CoverImage`.
 * Renders a neutral placeholder block while loading, a distinct music-note
 * glyph when the release genuinely has no art (`url` is null/empty — nothing
 * to fetch, so there's no reason to look like it's still loading),
 * downsizes known CDN URLs for thumbnails, routes slow CAA art through the
 * caching proxy (falling back to the direct URL if the proxy errors), and
 * clips to a rounded rect. Size via className (e.g. "w-20 h-20").
 */
export default function Cover({
  url,
  alt = '',
  className = '',
  rounded = 'rounded-[10px]',
  thumb = true,
  priority = false,
}: {
  url: string | null | undefined;
  alt?: string;
  className?: string;
  rounded?: string;
  thumb?: boolean;
  /** The page's main cover (above the fold): load first instead of lazily. */
  priority?: boolean;
}) {
  // 0 = preferred source, 1 = direct fallback (CAA only), 2 = placeholder
  const [state, setState] = useState<{ forUrl: string | null | undefined; attempt: number }>({
    forUrl: url,
    attempt: 0,
  });
  // Reset the attempt ladder when the url prop changes (recycled list rows)
  if (state.forUrl !== url) setState({ forUrl: url, attempt: 0 });
  const attempt = state.attempt;
  const setAttempt = (fn: (a: number) => number) =>
    setState((s) => ({ ...s, attempt: fn(s.attempt) }));

  // Covers used to wait for an IntersectionObserver, so the server HTML had no <img> at all and
  // no cover could start downloading until the JS bundle loaded and hydrated; even a cover already
  // in the browser cache drew a blank box first on every page (measured 2026-12-24). The <img> is
  // now in the HTML: the browser starts it with the page, and native lazy loading (Chrome starts
  // 1250-2500px ahead of the viewport) keeps long lists from fetching everything at once.
  let src: string | null = null;
  if (url && attempt < 2) {
    const direct = thumb ? thumbnailUrl(url) : url;
    src =
      isCaa(url) && attempt === 0 ? `/api/img?url=${encodeURIComponent(direct)}` : direct;
  }
  const onError = () => setAttempt((a) => (url && isCaa(url) && a === 0 ? 1 : 2));

  // An image that failed before hydration fired its error event before React attached onError,
  // so check once on mount (and after each src change) and run the fallback ladder ourselves.
  const imgRef = useRef<HTMLImageElement>(null);
  useEffect(() => {
    const img = imgRef.current;
    if (img && img.complete && img.naturalWidth === 0 && img.getAttribute('src')) onError();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src]);

  return (
    <div
      className={`relative overflow-hidden bg-divider shrink-0 ${rounded} ${className}`}
    >
      {!url ? (
        <div className="absolute inset-0 flex items-center justify-center">
          <Music className="w-[34%] h-[34%] text-muted" strokeWidth={1.75} />
        </div>
      ) : (
        src && (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            ref={imgRef}
            src={src}
            alt={alt}
            loading={priority ? 'eager' : 'lazy'}
            decoding="async"
            // App Router runs React's canary build, which knows fetchPriority (lowercase warned in dev).
            {...(priority ? ({ fetchPriority: 'high' } as Record<string, string>) : {})}
            onError={onError}
            className="absolute inset-0 h-full w-full object-cover"
          />
        )
      )}
    </div>
  );
}
