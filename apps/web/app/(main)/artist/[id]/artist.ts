import { rest, UUID_RE } from '../../../../lib/sj/serverCatalog';
import { pickHangulName, type HangulAlias } from '../../../../lib/sj/koreanName';

// Shared by layout.tsx (404 + JSON-LD + noindex) and [lang]/page.tsx (title/description). Both
// make the identical fetch, which Next dedupes within a render.

export interface ArtistInfo {
  name: string;
  coverUrl: string | null;
  isMissingId: boolean;
  /** Hangul name for Korean titles (빈지노 for Beenzino), or null. See koreanName.ts. */
  hangulName: string | null;
}

// The artist route accepts either a real artists.id (uuid) or a raw artist-name slug.
// Returns { isMissingId: true } only when the param IS a uuid and no artist row matches --
// an unambiguous "this id doesn't exist" case, safe to 404. A name-slug param that just has zero
// results isn't treated as missing here (that's more like a no-results search than a broken
// link, and the client page already has its own empty state for it) -- only the exact-id-lookup
// case is what this fixes. Throws if the fetch failed (serverCatalog `rest`), so a Supabase error
// isn't cached for a week as a page titled with the raw uuid.
export async function fetchArtist(rawId: string): Promise<ArtistInfo> {
  const decoded = decodeURIComponent(rawId);
  if (!UUID_RE.test(decoded)) return { name: decoded, coverUrl: null, isMissingId: false, hangulName: null };
  const rows = await rest<
    { name: string; cover_url: string | null; name_native: string | null; artist_aliases: HangulAlias[] }[]
  >(
    `artists?id=eq.${decoded}&select=name,cover_url,name_native,artist_aliases(alias,primary_for_locale)` +
      `&artist_aliases.script=eq.hangul`,
  );
  const row = rows[0];
  if (!row) return { name: decoded, coverUrl: null, isMissingId: true, hangulName: null };
  return {
    name: row.name,
    coverUrl: row.cover_url ?? null,
    isMissingId: false,
    hangulName: pickHangulName(row.name, row.name_native, row.artist_aliases),
  };
}

export function isUuidParam(rawId: string): boolean {
  return UUID_RE.test(decodeURIComponent(rawId));
}
