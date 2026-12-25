import { createHash } from 'node:crypto';
import type { NextRequest } from 'next/server';

// Caching image proxy for release covers.
//
// ~95% of the catalog's cover_url values are Cover Art Archive
// (coverartarchive.org), whose URLs 307-redirect to archive.org and take
// 1.5–2.5s on first load — the dominant cause of slow covers in the app. This
// route follows the redirect ONCE, server-side, and returns the bytes with a
// long immutable cache, so the Vercel edge CDN caches each image and every
// client after the first gets an instant edge hit (no redirect, no archive.org
// round-trip). iTunes/Deezer are already fast CDNs and are left direct on the
// client — only CAA/archive.org URLs are routed here (see iOS `thumbnailUrl`).

// Node runtime, not edge: archive.org rejects requests from Vercel's edge
// POPs (hard 502s in prod — flagged 2026-07-08); the serverless egress IPs
// get through. Edge caching of the response is unaffected (s-maxage below).
export const runtime = 'nodejs';
// Runs in Seoul with everything else (vercel.json `regions: ["icn1"]`).
// archive.org answers from icn1 too: verified 2026-10-11, 200s cold and 0.1s
// edge HITs warm. (A `preferredRegion = 'iad1'` pin was tried and ignored.)
export const maxDuration = 15;

// Permanent copies (2026-12-24). The CDN cache above is not enough on its own: every Vercel
// deployment gets a fresh cache key, so after each push (several a day) most covers were cold
// again and took 2-4 s through archive.org. The first fetch of a cover now saves it in the public
// Supabase Storage bucket `covers` (migration 20261224000000), and every later CDN miss reads that
// copy (~0.1 s) instead of going back to archive.org. Keyed by a hash of the full source URL, so
// each size (front-250, front-500) is its own object. Storage failures never fail a request: the
// proxy just falls back to fetching the source as before.
const STORE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL;
const STORE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const BUCKET = 'covers';

function storeKey(source: string): string {
  const h = createHash('sha256').update(source).digest('hex');
  return `${h.slice(0, 2)}/${h}`;
}

async function readStored(key: string): Promise<Response | null> {
  if (!STORE_URL) return null;
  try {
    const res = await fetch(`${STORE_URL}/storage/v1/object/public/${BUCKET}/${key}`, {
      cache: 'no-store', // never let Next's data cache remember a miss
      signal: AbortSignal.timeout(2500),
    });
    if (res.ok && (res.headers.get('content-type') ?? '').startsWith('image/')) return res;
  } catch {
    /* fall through to the source */
  }
  return null;
}

async function saveStored(key: string, bytes: Uint8Array, contentType: string): Promise<void> {
  if (!STORE_URL || !STORE_KEY) return;
  try {
    await fetch(`${STORE_URL}/storage/v1/object/${BUCKET}/${key}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${STORE_KEY}`,
        apikey: STORE_KEY,
        'Content-Type': contentType,
        'Cache-Control': 'max-age=31536000',
        'x-upsert': 'true',
      },
      body: bytes,
      cache: 'no-store',
      signal: AbortSignal.timeout(4000),
    });
  } catch {
    /* the next CDN miss just fetches the source again */
  }
}

function imageResponse(body: BodyInit | null, contentType: string, source: 'store' | 'origin'): Response {
  // The image for a given URL never changes -> cache for a year, immutable.
  // s-maxage caches at the Vercel edge; max-age caches on the client / URLCache.
  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Cache-Control': 'public, max-age=31536000, s-maxage=31536000, immutable',
      'X-Cover-Source': source,
    },
  });
}

// SSRF guard: only proxy the known cover-art image hosts.
const ALLOWED = ['coverartarchive.org', 'archive.org', 'mzstatic.com', 'dzcdn.net', 'maniadb.com'];
const hostAllowed = (h: string) => ALLOWED.some((d) => h === d || h.endsWith('.' + d));
/* ManiaDB serves its cover art over HTTP ONLY — its https endpoint answers 403. That makes those
   images unusable directly from an https page (mixed content is blocked), so they have to come
   through here. Plaintext is confined to this one allowlisted host: everything else must still be
   https, and the SSRF allowlist applies either way. ManiaDB is often the only source that has a
   Korean release's art at all — h3hyeon's deluxe is on no other service we can reach. */
const PLAINTEXT_OK = (h: string) => h === 'maniadb.com' || h.endsWith('.maniadb.com');

export async function GET(request: NextRequest) {
  const target = request.nextUrl.searchParams.get('url');
  if (!target) return new Response('missing url', { status: 400 });

  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return new Response('bad url', { status: 400 });
  }
  const schemeOk = u.protocol === 'https:' || (u.protocol === 'http:' && PLAINTEXT_OK(u.hostname));
  if (!schemeOk || !hostAllowed(u.hostname)) {
    return new Response('forbidden host', { status: 403 });
  }

  const key = storeKey(u.toString());
  const stored = await readStored(key);
  if (stored) return imageResponse(stored.body, stored.headers.get('content-type') ?? 'image/jpeg', 'store');

  // CAA/archive.org fails transiently on cold requests (observed: first hit
  // 502s, the immediate retry returns the image) — retry twice with backoff,
  // and cap each attempt so one hung socket can't eat the whole maxDuration.
  // With the year-long edge cache below, each image only ever needs to
  // succeed once.
  let upstream: Response | null = null;
  const backoff = [250, 750];
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(u.toString(), {
        headers: { 'User-Agent': 'sillajuku-cover-proxy/1.0', Accept: 'image/*' },
        // follows the CAA 307 -> archive.org redirect automatically
        signal: AbortSignal.timeout(6000),
      });
      if (res.ok) {
        upstream = res;
        break;
      }
      if (res.status === 404) {
        // No art exists — cache the miss at the edge so repeat views of the
        // same coverless release don't re-hit CAA (client falls back anyway).
        return new Response('not found', {
          status: 404,
          headers: { 'Cache-Control': 'public, s-maxage=86400' },
        });
      }
    } catch {
      /* retry */
    }
    if (attempt < 2) await new Promise((r) => setTimeout(r, backoff[attempt]));
  }
  if (!upstream) {
    // All attempts failed — hand the browser the direct URL instead of a dead
    // 502. CSP/remotePatterns already allow *.archive.org, so the <img> still
    // renders (slower) without waiting for the client-side onError ladder.
    // Not cached: the next viewer should retry the proxy path.
    return new Response(null, {
      status: 302,
      headers: { Location: u.toString(), 'Cache-Control': 'no-store' },
    });
  }

  const contentType = upstream.headers.get('content-type') ?? 'image/jpeg';
  if (!contentType.startsWith('image/')) {
    return new Response('not an image', { status: 415 });
  }

  // Read it whole (covers are ~20-100 KB) so the same bytes can be saved and returned. Awaiting
  // the save adds ~0.1-0.3 s, only on the first fetch of each cover ever.
  const bytes = new Uint8Array(await upstream.arrayBuffer());
  await saveStored(key, bytes, contentType);
  return imageResponse(bytes, contentType, 'origin');
}
