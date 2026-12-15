import { ImageResponse } from 'next/og';
import { fetchRatingStats, fetchRelease } from '../release';
import { koreanArtistLabel } from '../../../../../lib/sj/koreanName';
import { loadJakartaFonts, loadKoreanFonts } from '../../../../../lib/og-fonts';

// Link preview for album pages (2026-12-14): cover, title, artist and community score, so a link
// shared on KakaoTalk / Instagram / X shows the album instead of the generic site card. One per
// language, like the page: the Korean card says 평점 and uses the Hangul artist name.
//
// Hangul: Plus Jakarta Sans has no Hangul glyphs, so the card also loads Noto Sans KR subset to its
// own text, at the weights it uses (loadKoreanFonts). If that fails, next/og fetches a regular
// weight itself, so Korean never renders as boxes; it just looks lighter.
// Node.js runtime (the default): loadJakartaFonts reads the font files with node:fs.
export const alt = 'sillajuku album';
export const size = { width: 1200, height: 630 };
export const contentType = 'image/png';
// Scores move; a day keeps the card close to the page without re-rendering per share.
export const revalidate = 86400;

const COVER = 470;

/** The cover as a data URL, or null if it can't be fetched quickly (the card then has no cover). */
async function loadCover(url: string | null): Promise<string | null> {
  if (!url) return null;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
    if (!res.ok) return null;
    const type = res.headers.get('content-type') ?? 'image/jpeg';
    if (!type.startsWith('image/')) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    return `data:${type};base64,${buf.toString('base64')}`;
  } catch {
    return null;
  }
}

function clip(s: string, max: number): string {
  const chars = Array.from(s);
  return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : s;
}

export default async function AlbumOgImage({ params }: { params: { id: string; lang: string } }) {
  const ko = params.lang === 'ko';
  const fonts = await loadJakartaFonts();
  const release = await fetchRelease(params.id).catch(() => null);

  if (!release) {
    return new ImageResponse(
      (
        <div
          style={{
            width: '100%',
            height: '100%',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            background: '#F8F8F6',
            fontFamily: 'Plus Jakarta Sans',
            fontSize: 64,
            fontWeight: 800,
            color: '#1A1A18',
          }}
        >
          sillajuku
        </div>
      ),
      { ...size, fonts },
    );
  }

  const [{ count, average }, cover] = await Promise.all([
    fetchRatingStats(params.id).catch(() => ({ count: 0, average: null })),
    loadCover(release.cover_url),
  ]);

  const title = clip(release.native_title || release.title, 40);
  const artist = clip(
    ko ? koreanArtistLabel(release.artist_display, release.artist_hangul) : release.artist_display,
    44,
  );
  const typeLabel = ko
    ? release.release_group_type === 'ep'
      ? 'EP'
      : release.release_group_type === 'single'
        ? '싱글'
        : '앨범'
    : release.release_group_type === 'ep'
      ? 'EP'
      : release.release_group_type === 'single'
        ? 'Single'
        : 'Album';
  const year = release.first_release_date ? new Date(release.first_release_date).getFullYear() : null;
  const titleSize = Array.from(title).length > 22 ? 52 : 68;
  const scoreLabel = ko ? '평점 / 5' : 'rating / 5';
  const countLabel = ko ? `${count.toLocaleString()}명 평가` : `${count.toLocaleString()} ${count === 1 ? 'rating' : 'ratings'}`;
  const emptyLabel = ko ? '첫 평점을 남겨 보세요' : 'Be the first to rate it';
  const korean = await loadKoreanFonts(
    [title, artist, typeLabel, scoreLabel, countLabel, emptyLabel].join(''),
    [500, 600, 700, 800],
  );

  return new ImageResponse(
    (
      <div
        style={{
          width: '100%',
          height: '100%',
          display: 'flex',
          alignItems: 'center',
          background: '#F8F8F6',
          padding: '0 80px',
          fontFamily: '"Plus Jakarta Sans", "Noto Sans KR"',
          position: 'relative',
        }}
      >
        <div
          style={{ position: 'absolute', top: 0, left: 0, right: 0, height: 6, background: '#2979B7', display: 'flex' }}
        />

        {/* Cover */}
        {cover ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={cover}
            alt=""
            width={COVER}
            height={COVER}
            style={{ borderRadius: 20, objectFit: 'cover', boxShadow: '0 12px 40px rgba(0,0,0,0.18)' }}
          />
        ) : (
          <div style={{ width: COVER, height: COVER, borderRadius: 20, background: '#E6E6E2', display: 'flex' }} />
        )}

        {/* Text */}
        <div style={{ display: 'flex', flexDirection: 'column', marginLeft: 64, flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 24, fontWeight: 700, color: '#8C8C8A', display: 'flex', marginBottom: 28 }}>
            sillajuku
          </div>
          <div
            style={{
              fontSize: titleSize,
              fontWeight: 800,
              color: '#1A1A18',
              letterSpacing: '-1.5px',
              lineHeight: 1.08,
              display: 'flex',
            }}
          >
            {title}
          </div>
          <div style={{ fontSize: 30, fontWeight: 600, color: '#4A4A48', marginTop: 16, display: 'flex' }}>
            {artist}
          </div>
          <div style={{ fontSize: 22, fontWeight: 500, color: '#8C8C8A', marginTop: 8, display: 'flex' }}>
            {year ? `${typeLabel} · ${year}` : typeLabel}
          </div>

          {/* Score */}
          <div style={{ display: 'flex', alignItems: 'flex-end', marginTop: 40 }}>
            {count > 0 && average != null ? (
              <>
                <div style={{ fontSize: 84, fontWeight: 800, color: '#2979B7', lineHeight: 1, display: 'flex' }}>
                  {average.toFixed(1)}
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', marginLeft: 18, marginBottom: 8 }}>
                  <div style={{ fontSize: 26, fontWeight: 700, color: '#1A1A18', display: 'flex' }}>
                    {scoreLabel}
                  </div>
                  <div style={{ fontSize: 22, fontWeight: 500, color: '#8C8C8A', display: 'flex' }}>
                    {countLabel}
                  </div>
                </div>
              </>
            ) : (
              <div style={{ fontSize: 30, fontWeight: 700, color: '#2979B7', display: 'flex' }}>
                {emptyLabel}
              </div>
            )}
          </div>
        </div>
      </div>
    ),
    { ...size, fonts: [...fonts, ...korean] },
  );
}
