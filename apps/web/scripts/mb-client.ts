/**
 * MusicBrainz API client — the primary catalog source (RENOVATION_PLAN §2–4).
 *
 * - CC0 core data (commercial-OK). Identity = MBID.
 * - Hard rule: ONE global limiter at <=1 request/second per IP (MB returns 503 above that).
 *   Every MB-touching lane shares this module's single limiter.
 * - MB requires a descriptive User-Agent with contact info, or it may block you.
 *
 * Endpoints used:
 *   searchArtists      /ws/2/artist?query=         resolve a discovered name → candidate MBIDs
 *   getArtist          /ws/2/artist/{mbid}?inc=aliases+genres
 *   browseReleaseGroups/ws/2/release-group?artist={mbid}  (paginated)
 *   browseReleases     /ws/2/release?release-group={mbid}&inc=media   (pick representative edition)
 *   getRelease         /ws/2/release/{mbid}?inc=recordings+isrcs+artist-credits+media+genres
 */

const MB_BASE = 'https://musicbrainz.org/ws/2';
const CONTACT = process.env.MB_CONTACT || 'admin@sillajuku.com';
const USER_AGENT = `sillajuku/1.0 ( ${CONTACT} )`;
const MIN_INTERVAL_MS = 1100; // <1 req/s with headroom

function sleep(ms: number) { return new Promise<void>(r => setTimeout(r, ms)); }

// Single global limiter shared by every caller of this module.
let chain: Promise<void> = Promise.resolve();
let last = 0;
let lastActivity = Date.now(); // refreshed on every MB request dispatch — lets the pipeline
                               // watchdog tell a true hang (no MB calls) from a slow/throttled
                               // artist (MB calls still flowing, just between heartbeats).
function acquire(): Promise<void> {
  chain = chain.then(async () => {
    const wait = Math.max(0, MIN_INTERVAL_MS - (Date.now() - last));
    if (wait) await sleep(wait);
    last = Date.now();
    lastActivity = last;
  });
  return chain;
}
/** Wall-clock time of the most recent MB request dispatch (liveness signal). */
export function mbLastActivityAt(): number { return lastActivity; }

/**
 * MusicBrainz did not answer. Distinct from a 404, and that distinction is the whole point.
 *
 * mbGet used to return null for every failure alike -- exhausted network retries, a 503 after six
 * backoffs, a non-ok status, a body that would not parse -- and callers turn null into an empty list
 * (`data?.['release-groups'] ?? []`). So "MusicBrainz is throttling us" reached ingestArtist looking
 * exactly like "this artist has released nothing", and was WRITTEN DOWN as such: the artist marked
 * tracks_done with mb_rg_count 0 and next_check_at pushed out, from a transient condition.
 *
 * Measured live on 2026-09-26, while two MB-touching lanes ran at once and MB was returning 503s:
 * 84% of ingests recorded `0 groups, 0 recordings`, in an unbroken run of artists who plainly have
 * catalogues -- Kiss, Joji, Alex G, Seventeen, Jessie Ware, Ken Carson, The Internet. A failed
 * request must fail, so the ingest lane can leave the queue row alone and retry later, which is
 * behaviour it already has. Only a genuine 404 still returns null.
 */
export class MbUnavailableError extends Error {
  constructor(public readonly path: string, public readonly status: number | null) {
    super(`MusicBrainz unavailable (${status ?? 'network'}) for ${path}`);
    this.name = 'MbUnavailableError';
  }
}

async function mbGet(path: string, attempt = 0): Promise<any> {
  await acquire();
  let res: Response;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 30_000); // never let one call hang the pipeline
    try {
      res = await fetch(`${MB_BASE}${path}${path.includes('?') ? '&' : '?'}fmt=json`, {
        headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
        signal: ctrl.signal,
      });
    } finally { clearTimeout(timer); }
  } catch {
    if (attempt >= 5) throw new MbUnavailableError(path, null);
    await sleep(Math.min(30_000, 2_000 * 2 ** attempt));
    return mbGet(path, attempt + 1);
  }
  if (res.status === 503 || res.status === 429) {
    const wait = Math.min(60_000, 2_000 * 2 ** attempt); // MB throttle → back off
    process.stdout.write(`\n  [${res.status}] MB throttled — waiting ${wait / 1000}s… `);
    await sleep(wait);
    if (attempt >= 6) throw new MbUnavailableError(path, res.status);
    return mbGet(path, attempt + 1);
  }
  if (res.status === 404) return null;   // the entity really is not there — the ONE absent case
  if (!res.ok) throw new MbUnavailableError(path, res.status);
  try { return await res.json(); } catch { throw new MbUnavailableError(path, res.status); }
}

const enc = encodeURIComponent;

// ── Types (only the fields we use) ─────────────────────────────────────────────

export interface MbAlias {
  name: string;
  locale: string | null;
  primary: boolean | null;
  type: string | null;     // 'Artist name' | 'Legal name' | 'Search hint' ...
}
export interface MbArtistCandidate {
  id: string;              // MBID
  name: string;
  score: number;           // 0–100 search relevance
  type: string | null;     // 'Person' | 'Group' | ...
  country: string | null;
  area: string | null;
  disambiguation: string | null;
  aliases: string[];       // alias + sort-name variants — for alias-aware exact matching
}
/** One MB artist-artist relationship, as it bears on "whose discography is this?". */
export interface MbArtistRelation {
  type: string;            // 'is person' | 'member of band' | 'collaboration' | ...
  direction: string;       // 'forward' | 'backward'
  artistId: string;        // the OTHER artist's MBID
  artistName: string;
}
export interface MbArtistDetail {
  id: string;
  name: string;
  country: string | null;
  area: string | null;
  disambiguation: string | null;
  aliases: MbAlias[];
  genres: string[];
  genreVotes: MbGenreVote[];   // same genres WITH vote counts (artists.genre_evidence.musicbrainz)
  relations: MbArtistRelation[];
}
export interface MbCredit {
  mbid: string | null;   // credited artist's MBID (null for pure free-text credits)
  name: string;          // credited-as name for THIS release ("Kanye West", "Paloalto")
  joinphrase: string;    // separator that follows ("" | " & " | " feat. " | " x " …)
}

export interface MbReleaseGroup {
  id: string;
  title: string;
  primaryType: string | null;       // 'Album' | 'EP' | 'Single' | 'Broadcast' | 'Other'
  secondaryTypes: string[];         // 'Compilation' | 'Live' | 'Soundtrack' | 'Remix' ...
  firstReleaseDate: string | null;  // YYYY[-MM[-DD]]
  artistCredit: string;             // "Lady Gaga & Bradley Cooper"
  primaryArtistMbid: string | null; // first credited artist's MBID (to detect guest features)
  credits: MbCredit[];              // ordered artist credits (for the release_group_artists join)
  genres: string[];
  genreVotes: MbGenreVote[];        // same genres WITH their community vote counts (release_genres confidence)
}
export interface MbGenreVote {
  name: string;
  count: number;
}
export interface MbReleaseStub {
  id: string;
  status: string | null;            // 'Official' | 'Promotion' | 'Bootleg' ...
  date: string | null;
  country: string | null;
  trackCount: number;
  /** MB text-representation language (ISO 639-3) — the language of the TRACKLIST
   *  TITLES, not the lyrics (a Korean rap release with English titles is 'eng'). */
  language: string | null;
}
export interface MbTrack {
  position: number;
  discNumber: number;
  title: string;
  recordingId: string;              // MBID
  recordingTitle: string;
  artistCredit: string;
  lengthMs: number | null;
  isrcs: string[];
}

// ── API wrappers ───────────────────────────────────────────────────────────────

export interface MbReleaseGroupResult {
  id: string;       // MBID
  title: string;
  primaryType: string | null;
  artistCredit: string;
  firstReleaseDate: string | null;
  score: number;    // MB search relevance 0–100
}

export async function searchReleaseGroups(title: string, artist: string, limit = 5): Promise<MbReleaseGroupResult[]> {
  const t = title.replace(/(["\\])/g, '\\$1');
  const a = artist.replace(/(["\\])/g, '\\$1');
  // `artistname` (the artist ENTITY name) not `artist` (the per-release credit): "Another Green
  // World" is credited to "Eno" but the entity is "Brian Eno", so artist:"Brian Eno" wrongly
  // returns nothing. Empty artist → title-only (caller verifies the artist in code).
  const query = a ? `releasegroup:"${t}" AND artistname:"${a}"` : `releasegroup:"${t}"`;
  const data = await mbGet(`/release-group?query=${enc(query)}&limit=${limit}`);
  return (data?.['release-groups'] ?? []).map((rg: any): MbReleaseGroupResult => ({
    id: rg.id,
    title: rg.title,
    primaryType: rg['primary-type'] ?? null,
    artistCredit: creditPhrase(rg['artist-credit']),
    firstReleaseDate: rg['first-release-date'] || null,
    score: rg.score ?? 0,
  }));
}

export async function searchArtists(name: string, limit = 8): Promise<MbArtistCandidate[]> {
  // Search the NAME *and* ALIAS fields: many Korean artists' MB primary name is
  // Hangul (e.g. 혁오) with the romanized form ("Hyukoh") only as an alias, so a
  // name-only query misses them. Escape Lucene specials inside the quotes.
  const q = name.replace(/(["\\])/g, '\\$1');
  const data = await mbGet(`/artist?query=${enc(`artist:"${q}" OR alias:"${q}"`)}&limit=${limit}`);
  return (data?.artists ?? []).map((a: any): MbArtistCandidate => ({
    id: a.id,
    name: a.name,
    score: a.score ?? 0,
    type: a.type ?? null,
    country: a.country ?? null,
    area: a.area?.name ?? null,
    disambiguation: a.disambiguation ?? null,
    // alias names + sort-name; the search query matches the alias field (e.g. Korean
    // "우디" on an artist whose primary name is the romanized "Woody"), so a Hangul
    // query that can't exact-match the Latin primary name can still exact-match here.
    aliases: [
      ...(a.aliases ?? []).map((al: any) => al?.name).filter(Boolean),
      ...(a['sort-name'] ? [a['sort-name']] : []),
    ],
  }));
}

/**
 * MB's SEARCH endpoints now refuse `offset >= 500` with a hard 400 — only the first 500 results of
 * any Lucene query are reachable, whatever `count` claims. Measured 2026-09-30 against the live API:
 * `/artist?query=country:KR&limit=100&offset=400` → 200, `offset=500` and `offset=600` → 400.
 *
 * This is not a transient outage, so it must not be retried as one. Before this guard the AREA lane
 * (16,322 claimed results) and the NEWRELEASES lane (15,659) each paged straight into the wall and
 * then spun on it: 164 failed requests in the first five minutes after a restart, none of which
 * could ever succeed, all of them spending the shared MB rate budget that the INGEST lane needs.
 *
 * Returning an EMPTY PAGE rather than throwing is what actually stops the spin: all three paging
 * loops (discover-mb-area, discover-mb-newreleases, discover-ig-newreleases) break on an empty page
 * but keep going while `offset + PER < count`, so an error — or a short page with the real count —
 * leaves them looping. `count` is still reported truthfully for the log line.
 *
 * The lanes consequently see 500 results per query, not 16k. That is a COVERAGE limit, not a bug to
 * work around here: the way past it is narrower queries (AREA already splits by city, which is why
 * it finds artists `country:KR` misses), not deeper paging, which upstream no longer serves.
 */
export const MB_SEARCH_MAX_OFFSET = 400;

// One page of an arbitrary Lucene artist query (e.g. `country:KR AND tag:"hip hop"`). MBID comes
// straight from the result, so no name resolution is needed — captures Hangul-named artists too.
export interface MbArtistPage {
  count: number;
  artists: { id: string; name: string; country: string | null; type: string | null }[];
}
export async function searchArtistsByQuery(luceneQuery: string, limit = 100, offset = 0): Promise<MbArtistPage> {
  if (offset > MB_SEARCH_MAX_OFFSET) return { count: 0, artists: [] };
  const data = await mbGet(`/artist?query=${enc(luceneQuery)}&limit=${limit}&offset=${offset}`);
  const artists = (data?.artists ?? []).map((a: any) => ({
    id: a.id,
    name: a.name,
    country: a.country ?? a.area?.['iso-3166-1-codes']?.[0] ?? null,
    type: a.type ?? null,
  }));
  return { count: data?.count ?? 0, artists };
}

// One page of an arbitrary Lucene RELEASE-GROUP query (e.g. `firstreleasedate:[2026-07-01 TO *]`).
// The counterpart to searchArtistsByQuery, and the basis of the NEWRELEASES lane: asking MB "what
// came out since X?" costs ~1 request per 100 groups, versus ~3 requests PER ARTIST to ask 67k
// artists the same question one at a time. Artist MBIDs come straight off the credit, so the caller
// can intersect against the catalog without any name resolution.
/** Does this release group still exist in MusicBrainz? 'gone' = 404 (deleted); 'merged' = MB answers
 *  with a different MBID (merged into another group); 'exists' otherwise. Throws MbUnavailableError
 *  when MB can't answer, so an outage is never read as a deletion. */
export async function releaseGroupStatus(mbid: string): Promise<'exists' | 'gone' | 'merged'> {
  const g = await mbGet(`/release-group/${mbid}`);
  if (!g) return 'gone';
  return g.id && g.id !== mbid ? 'merged' : 'exists';
}

export interface MbReleaseGroupPage {
  count: number;
  groups: {
    id: string;
    title: string;
    primaryType: string | null;
    firstReleaseDate: string | null;
    artistMbids: string[];   // every credited artist, not just the first
    artistCredit: string;
  }[];
}
export async function searchReleaseGroupsByQuery(luceneQuery: string, limit = 100, offset = 0): Promise<MbReleaseGroupPage> {
  if (offset > MB_SEARCH_MAX_OFFSET) return { count: 0, groups: [] };
  const data = await mbGet(`/release-group?query=${enc(luceneQuery)}&limit=${limit}&offset=${offset}`);
  const groups = (data?.['release-groups'] ?? []).map((rg: any) => ({
    id: rg.id,
    title: rg.title,
    primaryType: rg['primary-type'] ?? null,
    firstReleaseDate: rg['first-release-date'] || null,
    artistMbids: (rg['artist-credit'] ?? [])
      .map((c: any) => c?.artist?.id)
      .filter((id: unknown): id is string => typeof id === 'string'),
    artistCredit: creditPhrase(rg['artist-credit']),
  }));
  return { count: data?.count ?? 0, groups };
}

/**
 * An artist's ISO 3166-1 country. MB's own `country` is only set when the
 * artist's area IS a country; when the area is a subdivision it's null, but
 * the area still carries an ISO 3166-2 code ("JP-13") whose prefix is the
 * country. The birthplace (begin-area) is deliberately not used — where an
 * artist was born isn't where they're from as an act.
 */
export function artistCountry(a: any): string | null {
  const c = a?.country ?? a?.area?.['iso-3166-1-codes']?.[0] ?? a?.area?.['iso-3166-2-codes']?.[0]?.slice(0, 2);
  return typeof c === 'string' && /^[A-Z]{2}$/i.test(c) ? c.toUpperCase() : null;
}

export async function getArtist(mbid: string): Promise<MbArtistDetail | null> {
  /* artist-rels rides along on this existing request, so the persona graph costs ZERO extra MB
     calls. It is what lets one artist's page show work released under their other names: MF DOOM
     is `member of band` Madvillain / DANGERDOOM / JJ DOOM / NehruvianDOOM, and `is person`
     Daniel Dumile -- who in turn is `is person` Viktor Vaughn, King Geedorah and Metal Fingers.
     Without it those five albums sit on pages nobody navigates to, which is the whole reason our
     DOOM discography looked nothing like Spotify's. */
  const a = await mbGet(`/artist/${mbid}?inc=${enc('aliases genres artist-rels')}`);
  if (!a) return null;
  return {
    id: a.id,
    name: a.name,
    country: artistCountry(a),
    area: a.area?.name ?? null,
    disambiguation: a.disambiguation ?? null,
    aliases: (a.aliases ?? []).map((al: any): MbAlias => ({
      name: al.name, locale: al.locale ?? null, primary: al.primary ?? null, type: al.type ?? null,
    })),
    genres: sortGenresByVotes(a.genres),
    genreVotes: genreVotes(a.genres),
    relations: (a.relations ?? [])
      .filter((r: any) => r?.artist?.id)
      .map((r: any): MbArtistRelation => ({
        type: String(r.type ?? ''),
        direction: String(r.direction ?? ''),
        artistId: r.artist.id,
        artistName: r.artist.name ?? '',
      })),
  };
}

// MB returns genres ALPHABETICALLY with a per-genre community vote `count` —
// sort by votes so genres[] is importance-ordered (main genre first) instead
// of alphabetical. Ties keep MB's alphabetical order (stable sort).
function sortGenresByVotes(genres: any[] | null | undefined): string[] {
  return genreVotes(genres).map((g) => g.name);
}

// The vote-sorted genres keeping each vote count — the per-source `confidence`
// the release_genres writer stores (GENRE_TAXONOMY.md Phase 3).
function genreVotes(genres: any[] | null | undefined): MbGenreVote[] {
  return [...(genres ?? [])]
    .sort((a, b) => (b?.count ?? 0) - (a?.count ?? 0))
    .filter((g: any) => g?.name)
    .map((g: any) => ({ name: g.name as string, count: Number(g.count ?? 0) }));
}

/**
 * How many release groups MusicBrainz holds for this artist, in ONE request.
 *
 * The freshness lane's actual question is "has anything changed since last time?", and a full
 * browse (N requests, then a full re-ingest) is an absurdly expensive way to ask it. MusicBrainz
 * reports `release-group-count` on every browse response, so limit=1 answers it directly. Uses the
 * same type filter as browseReleaseGroups so the two counts are comparable.
 *
 * Returns null when MusicBrainz does not report a count, so callers can tell "unknown" from 0 and
 * fall back to the expensive path rather than concluding nothing exists.
 */
export async function countArtistReleaseGroups(artistMbid: string): Promise<number | null> {
  const data = await mbGet(
    `/release-group?artist=${artistMbid}&type=${enc('album|ep|single')}&limit=1&offset=0`,
  );
  const n = data?.['release-group-count'];
  return typeof n === 'number' ? n : null;
}

export async function browseReleaseGroups(artistMbid: string): Promise<MbReleaseGroup[]> {
  const out: MbReleaseGroup[] = [];
  let offset = 0;
  for (;;) {
    const data = await mbGet(
      `/release-group?artist=${artistMbid}&type=${enc('album|ep|single')}&inc=${enc('genres artist-credits')}&limit=100&offset=${offset}`,
    );
    const rgs: any[] = data?.['release-groups'] ?? [];
    for (const rg of rgs) {
      out.push({
        id: rg.id,
        title: rg.title,
        primaryType: rg['primary-type'] ?? null,
        secondaryTypes: rg['secondary-types'] ?? [],
        firstReleaseDate: rg['first-release-date'] || null,
        artistCredit: creditPhrase(rg['artist-credit']),
        primaryArtistMbid: rg['artist-credit']?.[0]?.artist?.id ?? null,
        credits: parseCredits(rg['artist-credit']),
        genres: sortGenresByVotes(rg.genres),
        genreVotes: genreVotes(rg.genres),
      });
    }
    const total = data?.['release-group-count'] ?? out.length;
    offset += rgs.length;
    if (rgs.length === 0 || offset >= total) break;
  }
  return out;
}

export async function browseReleases(releaseGroupMbid: string): Promise<MbReleaseStub[]> {
  const data = await mbGet(`/release?release-group=${releaseGroupMbid}&inc=media&limit=100`);
  return (data?.releases ?? []).map((r: any): MbReleaseStub => ({
    id: r.id,
    status: r.status ?? null,
    date: r.date || null,
    country: r.country ?? null,
    trackCount: (r.media ?? []).reduce((n: number, m: any) => n + (m['track-count'] ?? 0), 0),
    language: r['text-representation']?.language ?? null,
  }));
}

// Parse a release's media[] → flat track list (recordings + ISRCs + disc/position).
// Skips video recordings (bonus-DVD music videos, "Dance Shot" clips, making-ofs,
// interviews, etc — common on JP CD+DVD singles): MB's `recording.video` flag marks
// them, and they aren't songs, so they don't belong in a tracklist.
// Split a release's media into real audio vs MB-flagged video, instead of silently dropping the
// video half. Callers that DELETE need the video list too: "absent from the audio list" alone
// can't tell a bonus-DVD music video (safe to remove) from a recording MB merged or re-edited away
// (real audio that just moved). parseMedia keeps the old audio-only contract for every other caller.
export interface MbReleaseTracksSplit { audio: MbTrack[]; video: MbTrack[] }
function parseMediaSplit(media: any[] | undefined): MbReleaseTracksSplit {
  const audio: MbTrack[] = [];
  const video: MbTrack[] = [];
  for (const m of media ?? []) {
    const disc = m.position ?? 1;
    for (const t of m.tracks ?? []) {
      const rec = t.recording ?? {};
      const bucket = rec.video === true ? video : audio;
      bucket.push({
        position: t.position ?? bucket.length + 1,
        discNumber: disc,
        title: t.title ?? rec.title ?? '',
        recordingId: rec.id,
        recordingTitle: rec.title ?? t.title ?? '',
        artistCredit: creditPhrase(t['artist-credit'] ?? rec['artist-credit']),
        lengthMs: t.length ?? rec.length ?? null,
        isrcs: rec.isrcs ?? [],
      });
    }
  }
  return { audio, video };
}

function parseMedia(media: any[] | undefined): MbTrack[] {
  const tracks: MbTrack[] = [];
  for (const m of media ?? []) {
    const disc = m.position ?? 1;
    for (const t of m.tracks ?? []) {
      const rec = t.recording ?? {};
      if (rec.video === true) continue;
      tracks.push({
        position: t.position ?? tracks.length + 1,
        discNumber: disc,
        title: t.title ?? rec.title ?? '',
        recordingId: rec.id,
        recordingTitle: rec.title ?? t.title ?? '',
        artistCredit: creditPhrase(t['artist-credit'] ?? rec['artist-credit']),
        lengthMs: t.length ?? rec.length ?? null,
        isrcs: rec.isrcs ?? [],
      });
    }
  }
  return tracks;
}

// Returns null when the MB fetch itself failed (network error / exhausted 503
// retries) — as opposed to an empty array, which means the release genuinely
// parsed to zero audio tracks. Callers that DELETE based on this diff (e.g.
// cleanup-video-tracks) MUST distinguish the two: a throttled fetch that
// couldn't verify the release is not evidence that its stored tracks are bad.
// Same fetch + same null-vs-empty contract as getReleaseTracksOrNull, but keeps the video half.
// One MB request serves both lists, so classifying costs nothing extra over the plain diff.
export async function getReleaseTracksSplitOrNull(releaseMbid: string): Promise<MbReleaseTracksSplit | null> {
  const r = await mbGet(`/release/${releaseMbid}?inc=${enc('recordings isrcs artist-credits media')}`);
  return r ? parseMediaSplit(r.media) : null;
}

export async function getReleaseTracksOrNull(releaseMbid: string): Promise<MbTrack[] | null> {
  const r = await mbGet(`/release/${releaseMbid}?inc=${enc('recordings isrcs artist-credits media')}`);
  return r ? parseMedia(r.media) : null;
}

export async function getReleaseTracks(releaseMbid: string): Promise<MbTrack[]> {
  return (await getReleaseTracksOrNull(releaseMbid)) ?? [];
}

// A release edition WITH its tracks + the release-group it belongs to.
export interface MbArtistRelease {
  id: string;
  rgId: string | null;       // release-group MBID
  status: string | null;
  date: string | null;
  country: string | null;
  trackCount: number;
  coverFront: boolean;       // Cover Art Archive has front art for this release
  tracks: MbTrack[];
  /** MB text-representation language (ISO 639-3) — the language of the TRACKLIST
   *  TITLES, not the lyrics (a Korean rap release with English titles is 'eng'). */
  language: string | null;
  /** Barcode as MB holds it: '' = editor recorded "no barcode", null = not entered. */
  barcode: string | null;
  /** Label names from label-info; MB's special "[no label]" label is dropped, so [] = no label known. */
  labels: string[];
}

// Bulk-fetch ALL of an artist's release editions WITH tracks+ISRCs in pages of 100.
// One paginated call replaces (browseReleases + getReleaseTracks) per release-group —
// the big throughput win for prolific artists.
const MAX_RELEASE_PAGES = 40; // cap heavily-featured artists (Future/Drake) at 4000 releases

export async function browseArtistReleases(artistMbid: string): Promise<MbArtistRelease[]> {
  return (await browseArtistReleasesDetailed(artistMbid)).releases;
}

/**
 * As browseArtistReleases, but reports whether the listing was cut short.
 *
 * THE CAP IS NOT COSMETIC FOR EVERY CALLER. `/release?artist=` returns every release the artist is
 * CREDITED on, features and compilation appearances included, so prolific or heavily-featured
 * artists blow past MAX_RELEASE_PAGES -- measured on the 12 largest catalogues here, 5 truncated,
 * the worst at 1,530 of 3,563 editions (43%). For the ingest that only means fewer editions
 * considered. For any caller reasoning about ABSENCE -- "this release group has no Official
 * edition, so delete it" -- a truncated list is actively dangerous: the official pressing may
 * simply be past the cap. Such callers must check `truncated` and decline to conclude.
 */
export async function browseArtistReleasesDetailed(
  artistMbid: string,
  opts: { maxTotal?: number } = {},
): Promise<{ releases: MbArtistRelease[]; truncated: boolean; seen: number; total: number }> {
  const out: MbArtistRelease[] = [];
  let truncated = false, total = 0;
  let offset = 0, page = 0;
  // EARLY BAIL. MusicBrainz reports `release-count` on the very first page, so a caller that cannot
  // use a partial listing should not pay to page one. Without this, discovering that an artist
  // truncates costs the full MAX_RELEASE_PAGES -- 40 requests at 1 req/sec, ~3.5 minutes each --
  // only to throw the result away. maxTotal is deliberately set below the observed cut-off rather
  // than at MAX_RELEASE_PAGES*100: pages come back well short of the 100 requested (1,530 rows over
  // 40 pages for the Rolling Stones), so real capacity is far under 4,000 and cannot be computed
  // from the page size.
  for (;;) {
    const data = await mbGet(
      `/release?artist=${artistMbid}&inc=${enc('recordings isrcs artist-credits media release-groups labels')}&limit=100&offset=${offset}`,
    );
    const rs: any[] = data?.releases ?? [];
    for (const r of rs) out.push(toArtistRelease(r));
    total = data?.['release-count'] ?? out.length;
    offset += rs.length;
    page++;
    if (opts.maxTotal != null && total > opts.maxTotal && offset < total) {
      process.stdout.write(`\n  [mb] ${total} releases for ${artistMbid} exceeds maxTotal ${opts.maxTotal} — not paging `);
      truncated = true;
      break;
    }
    if (rs.length === 0 || offset >= total) break;
    if (page >= MAX_RELEASE_PAGES) {
      process.stdout.write(`\n  [mb] capped at ${offset}/${total} releases for ${artistMbid} (heavily featured) `);
      truncated = true;
      break;
    }
  }
  return { releases: out, truncated, seen: offset, total: total || out.length };
}

function toArtistRelease(r: any): MbArtistRelease {
  return {
    id: r.id,
    rgId: r['release-group']?.id ?? null,
    status: r.status ?? null,
    date: r.date || null,
    country: r.country ?? null,
    trackCount: (r.media ?? []).reduce((n: number, m: any) => n + (m['track-count'] ?? (m.tracks?.length ?? 0)), 0),
    coverFront: r['cover-art-archive']?.front ?? false,
    tracks: parseMedia(r.media),
    language: r['text-representation']?.language ?? null,
    barcode: r.barcode ?? null,
    // 'labels' in inc costs no extra request: it rides the same browse page (junk-rule.ts reads it).
    labels: ((r['label-info'] ?? []) as any[]).map(li => li?.label?.name as string | undefined)
      .filter((n): n is string => !!n && n !== '[no label]'),
  };
}

/**
 * Every edition of ONE release group, with tracks. The artist-level listing above is capped, and
 * for a prolific artist the editions of a given group can sit entirely past the cap; asking by
 * release group cannot be truncated that way. Usually one request (a group rarely has over 100
 * editions). `truncated` is true only if the page cap was hit, in which case absence proves nothing.
 */
const MAX_RG_RELEASE_PAGES = 5;
export async function browseReleaseGroupEditions(
  releaseGroupMbid: string,
): Promise<{ releases: MbArtistRelease[]; truncated: boolean }> {
  const out: MbArtistRelease[] = [];
  for (let offset = 0, page = 0; ; page++) {
    const data = await mbGet(
      `/release?release-group=${releaseGroupMbid}&inc=${enc('recordings isrcs artist-credits media release-groups labels')}&limit=100&offset=${offset}`,
    );
    const rs: any[] = data?.releases ?? [];
    for (const r of rs) out.push(toArtistRelease(r));
    offset += rs.length;
    const total = data?.['release-count'] ?? out.length;
    if (rs.length === 0 || offset >= total) return { releases: out, truncated: false };
    if (page + 1 >= MAX_RG_RELEASE_PAGES) return { releases: out, truncated: true };
  }
}

// Ordered artist credits for a single release group (for the release_group_artists backfill).
export async function getReleaseGroupCredits(mbid: string): Promise<MbCredit[]> {
  const data = await mbGet(`/release-group/${mbid}?inc=${enc('artist-credits')}`);
  return parseCredits(data?.['artist-credit']);
}

// ── helpers ──────────────────────────────────────────────────────────────────

function creditPhrase(credit: any[] | undefined): string {
  if (!Array.isArray(credit)) return '';
  return credit.map(c => `${c.name ?? c.artist?.name ?? ''}${c.joinphrase ?? ''}`).join('').trim();
}

// Ordered, structured artist credits for the release_group_artists join table.
function parseCredits(credit: any[] | undefined): MbCredit[] {
  if (!Array.isArray(credit)) return [];
  return credit.map(c => ({
    mbid: c.artist?.id ?? null,
    name: c.name ?? c.artist?.name ?? '',
    joinphrase: c.joinphrase ?? '',
  })).filter(c => c.name);
}

/**
 * Light edition listing for the tracklist-language backfill: every release the
 * artist is credited on, as { rgId, status, language } only (no media/recordings,
 * so each page is small). Caps at maxPages×100 releases — a partial listing is
 * fine here, the language is a plurality over whatever editions were seen.
 */
export async function browseArtistReleaseLanguages(
  artistMbid: string,
  maxPages = 10,
): Promise<{ rgId: string; status: string | null; language: string | null }[]> {
  const out: { rgId: string; status: string | null; language: string | null }[] = [];
  for (let page = 0, offset = 0; page < maxPages; page++) {
    const data = await mbGet(`/release?artist=${artistMbid}&inc=release-groups&limit=100&offset=${offset}`);
    const rs: any[] = data?.releases ?? [];
    for (const r of rs) {
      const rgId = r['release-group']?.id;
      if (rgId) out.push({ rgId, status: r.status ?? null, language: r['text-representation']?.language ?? null });
    }
    offset += rs.length;
    if (rs.length === 0 || offset >= (data?.['release-count'] ?? 0)) break;
  }
  return out;
}

export { MB_BASE, USER_AGENT };
