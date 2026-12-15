import { albumCommunityScoresServer, communityStats, rest, UUID_RE } from '../../../../lib/sj/serverCatalog';
import { pickHangulName, type HangulAlias } from '../../../../lib/sj/koreanName';

// Shared by layout.tsx (404 + JSON-LD) and [lang]/page.tsx (title/description). Both make the
// identical fetch, which Next dedupes within a render.

export interface ReleaseRow {
  title: string;
  artist_display: string;
  native_title: string | null;
  release_group_type: string | null;
  first_release_date: string | null;
  cover_url: string | null;
  /** Hangul name of the artist for Korean titles (빈지노 for Beenzino), or null. See koreanName.ts. */
  artist_hangul: string | null;
}

interface ReleaseQueryRow extends Omit<ReleaseRow, 'artist_hangul'> {
  artists: { name: string; name_native: string | null; artist_aliases: HangulAlias[] } | null;
}

/** null = no such album (non-uuid id, or no row). Throws if the fetch failed (serverCatalog `rest`). */
export async function fetchRelease(id: string): Promise<ReleaseRow | null> {
  if (!UUID_RE.test(id)) return null;
  const rows = await rest<ReleaseQueryRow[]>(
    `release_groups?id=eq.${id}&select=title,artist_display,native_title,release_group_type,first_release_date,cover_url,` +
      `artists!release_groups_primary_artist_id_fkey(name,name_native,artist_aliases(alias,primary_for_locale))` +
      `&artists.artist_aliases.script=eq.hangul`,
  );
  const row = rows[0];
  if (!row) return null;
  const { artists, ...release } = row;
  // Only when the credit IS the primary artist: "A & B" credits keep their Latin text, since a
  // Hangul name for A alone would misname the release.
  const artist_hangul =
    artists && artists.name === row.artist_display
      ? pickHangulName(artists.name, artists.name_native, artists.artist_aliases)
      : null;
  return { ...release, artist_hangul };
}

// The same scores and formula the page shows (lib/sj/serverCatalog.ts) -- structured data has to
// match what's actually on the page, or it risks a Google manual action for misleading markup.
// get_album_community_scores includes private accounts (anonymously), like the page's own number;
// this used to read `ratings` directly, which RLS filters down to public accounts.
export async function fetchRatingStats(releaseGroupId: string): Promise<{ count: number; average: number | null }> {
  const { count, avg } = communityStats(await albumCommunityScoresServer(releaseGroupId));
  return { count, average: avg };
}
