import { unstable_cache } from 'next/cache';
import { createServerClient } from '../supabaseServer';
import { preferHangulName } from '../sj/display';

// Albums we want search engines to find first (2026-12-26).
//
// Why this exists: the homepage and charts render their album lists in the browser, so the HTML
// Googlebot reads had zero /album/ links. Its only route to an album was the ~820k-URL sitemap,
// which lists everything in uuid order at equal priority, so Google indexed a random sample
// (William Boyce, Jenő Jandó...) instead of the albums people search for (빈지노 NOWITZKI).
// These lists feed the crawlable link block (components/seo/FeaturedAlbumLinks) and the priority
// sitemap (sitemap id FEATURED_SITEMAP_ID in lib/sitemapPages.ts).
//
// Sources, in this order: albums people rated most, then the Silla leaderboard for Korea and
// globally (critic + listener consensus -- the Korean canon our audience searches for).

export interface FeaturedAlbum {
  id: string;
  title: string;
  artist: string;
}

interface Row {
  release_id: string;
  title: string;
  artist: string;
  native_title?: string | null;
  artist_native?: string | null;
}

const SIX_HOURS = 6 * 60 * 60;

async function load(mostRated: number, sillaPages: number): Promise<FeaturedAlbum[]> {
  const db = createServerClient();
  if (!db) return [];
  const silla = (country: string | null, page: number) =>
    db.rpc('get_silla_leaderboard', { p_genre: null, p_country: country, p_limit: 100, p_offset: page * 100 });
  const calls = [
    db.rpc('get_charts_most_rated', { p_limit: mostRated }),
    ...Array.from({ length: sillaPages }, (_, p) => silla('kr', p)),
    ...Array.from({ length: sillaPages }, (_, p) => silla(null, p)),
  ];
  const results = await Promise.all(calls.map((c) => Promise.resolve(c).catch(() => ({ data: null, error: true }))));
  const seen = new Set<string>();
  const out: FeaturedAlbum[] = [];
  for (const res of results) {
    for (const r of ((res.data as Row[] | null) ?? [])) {
      if (!r?.release_id || seen.has(r.release_id)) continue;
      seen.add(r.release_id);
      out.push({
        id: r.release_id,
        title: preferHangulName(r.title, r.native_title),
        artist: preferHangulName(r.artist, r.artist_native),
      });
    }
  }
  // Throw on a total failure so unstable_cache doesn't store an empty list for six hours.
  if (!out.length) throw new Error('[featuredAlbums] every source failed');
  return out;
}

/** ~100-300 albums for the on-page link block. Empty (never throws) when the DB is unreachable. */
export async function featuredAlbums(): Promise<FeaturedAlbum[]> {
  try {
    return await unstable_cache(() => load(100, 1), ['seo-featured-albums-v1'], { revalidate: SIX_HOURS })();
  } catch {
    return [];
  }
}

/** The larger list for the priority sitemap. Throws on failure (crawlers retry a failed sitemap). */
export async function featuredAlbumsForSitemap(): Promise<FeaturedAlbum[]> {
  if (!process.env.NEXT_PUBLIC_SUPABASE_URL) return []; // CI build with no database
  return unstable_cache(() => load(1000, 3), ['seo-featured-albums-sitemap-v1'], { revalidate: SIX_HOURS })();
}
