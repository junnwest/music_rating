import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import ArtistPageClient from '../ArtistPageClient';
import { fetchArtist } from '../artist';
import { loadArtistInitial } from '../../../../../lib/sj/serverCatalog';
import { ServerLanguage } from '../../../../../lib/i18n';
import { koreanArtistLabel } from '../../../../../lib/sj/koreanName';
import { isUuidParam } from '../artist';

const BASE_URL = 'https://www.sillajuku.com';

// Server wrapper (2026-11-12): sends the artist's name, photo, stats and discography in the first
// HTML (crawlers used to get "Artist — community avg 0 · 0 ratings" and a dash for the name).
// Name-slug URLs (not a uuid) get null and load in the browser as before; they're noindex anyway.
// Keyed by id so moving between artists remounts with that artist's data.
//
// Cached on the CDN for 7 days, one copy per language; see album/[id]/[lang]/page.tsx and
// middleware.ts (2026-11-24).
export const revalidate = 604800;

type Lang = 'en' | 'ko';
type Params = { id: string; lang: string };

function langOf(params: Params): Lang {
  if (params.lang !== 'en' && params.lang !== 'ko') notFound();
  return params.lang;
}

export function generateStaticParams() {
  return [];
}

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const ko = langOf(params) === 'ko';
  const { name, hangulName } = await fetchArtist(params.id);
  // Korean title carries the Hangul name and the words people search with ("빈지노 평점"); same
  // reasoning and URL scheme as album/[id]/[lang]/page.tsx (SEO, 2026-12-14).
  const pageTitle = ko ? `${koreanArtistLabel(name, hangulName)} 앨범 평점 · 리뷰 — sillajuku` : `${name} — sillajuku`;
  const namePossessive = hangulName ? `${hangulName}(${name})의` : `${name}의`;
  const description = ko
    ? `${namePossessive} 디스코그래피와 앨범별 리스너 평점, 리뷰·평론을 sillajuku에서 확인하세요.`
    : `Explore ${name}'s discography, community ratings, and reviews on sillajuku.`;
  // Name-slug URLs are noindex (layout.tsx), so only real ids get canonical/hreflang links.
  const enUrl = `${BASE_URL}/artist/${params.id}`;
  const koUrl = `${enUrl}/ko`;
  const url = ko ? koUrl : enUrl;
  return {
    title: pageTitle,
    description,
    ...(isUuidParam(params.id)
      ? { alternates: { canonical: url, languages: { en: enUrl, ko: koUrl, 'x-default': enUrl } } }
      : {}),
    openGraph: { title: pageTitle, description, url, locale: ko ? 'ko_KR' : 'en_US' },
    twitter: { title: pageTitle, description },
  };
}

export default async function ArtistPage({ params }: { params: Params }) {
  const lang = langOf(params);
  const initial = await loadArtistInitial(decodeURIComponent(params.id));
  // Korean HTML for Korean visitors / crawlers; see ServerLanguage.
  return (
    <ServerLanguage lang={lang}>
      <ArtistPageClient key={params.id} initial={initial} />
    </ServerLanguage>
  );
}
