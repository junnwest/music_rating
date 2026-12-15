import { NextResponse, type NextRequest } from 'next/server';

// Album and artist pages are cached on Vercel's CDN (ISR, 7 days) -- 2026-11-24. About 94% of
// all server work was crawlers rendering /album/[id] fresh on every request: those pages read the
// visitor's language from cookies/headers, which makes a Next page dynamic (uncacheable).
//
// The language is now decided here instead, and the request is rewritten internally to
// /album/<id>/<lang>, so each page has exactly two cacheable versions (en, ko). The browser URL
// doesn't change. Same rule as lib/i18n/server.ts getServerLang: the sj-lang cookie, else a
// Korean first Accept-Language (Naver's crawler sends one), else English.
//
// /<id>/ko is public (SEO, 2026-12-14): Googlebot sends no Accept-Language, so the bare URL only
// ever showed it English and the Korean page ("빈지노 - NOWITZKI 앨범 평점 · 리뷰") was never
// indexed. Now the bare URL is the English canonical (and x-default), /ko is always Korean, and
// both pages carry canonical + hreflang links to each other ([lang]/page.tsx generateMetadata),
// so they are language versions, not duplicates. /<id>/en has no reason to exist publicly: it
// redirects to the bare URL. Humans still get their own language at the bare URL as before.

function langFor(req: NextRequest): 'en' | 'ko' {
  const stored = req.cookies.get('sj-lang')?.value;
  if (stored === 'en' || stored === 'ko') return stored;
  const primary = (req.headers.get('accept-language') ?? '').split(',')[0]?.split(';')[0]?.trim() ?? '';
  return primary.startsWith('ko') ? 'ko' : 'en';
}

export function middleware(req: NextRequest) {
  const parts = req.nextUrl.pathname.split('/').filter(Boolean); // ['album', id] or ['album', id, lang]
  if (parts.length === 2) {
    const url = req.nextUrl.clone();
    url.pathname = `/${parts[0]}/${parts[1]}/${langFor(req)}`;
    return NextResponse.rewrite(url);
  }
  if (parts.length === 3 && parts[2] === 'en') {
    const url = req.nextUrl.clone();
    url.pathname = `/${parts[0]}/${parts[1]}`;
    return NextResponse.redirect(url, 308);
  }
  return NextResponse.next();
}

export const config = {
  matcher: ['/album/:path*', '/artist/:path*'],
};
