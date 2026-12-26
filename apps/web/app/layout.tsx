import './globals.css';
import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import ReactDOM from 'react-dom';
import { Plus_Jakarta_Sans } from 'next/font/google';
import NextTopLoader from 'nextjs-toploader';
import PostHogProvider from '../components/PostHogProvider';
import IosAppRedirect from '../components/IosAppRedirect';
import { ThemeProvider } from '../components/ThemeProvider';
import { LanguageProvider } from '../lib/i18n';

const jakarta = Plus_Jakarta_Sans({
  subsets: ['latin'],
  weight: ['400', '500', '600', '700', '800'],
  variable: '--font-jakarta',
});

// Descriptive on purpose (2026-11-12): the old title/description ("sillajuku" / "Every record
// you've loved.") never said music, albums or ratings, so the homepage had nothing to rank on for
// "music rating app"-type searches. Pages with their own generateMetadata (album, artist, charts,
// mix, profile) override this; the rest inherit it.
// Kept within Naver Search Advisor's limits (title <= 40 chars, description <= 80). The homepage
// has its own en/ko version in app/(main)/page.tsx.
const SITE_TITLE = 'sillajuku — Rate albums, map your taste';
const SITE_DESCRIPTION = 'Rate and review albums, see community scores, and map your music taste.';

export const metadata: Metadata = {
  title: SITE_TITLE,
  description: SITE_DESCRIPTION,
  // www, not the bare apex -- sillajuku.com 307-redirects to www.sillajuku.com at the
  // infrastructure level, so the bare apex is never actually where content is served from.
  // Matters beyond cosmetics: Google's sitemap fetcher (unlike a browser) doesn't reliably
  // follow that redirect, which is why the submitted sitemap showed "Couldn't fetch" in Search
  // Console -- confirmed live (apex returns 307, www returns 200 directly, no hop).
  metadataBase: new URL('https://www.sillajuku.com'),
  openGraph: {
    title: SITE_TITLE,
    description: SITE_DESCRIPTION,
    url: 'https://www.sillajuku.com',
    siteName: 'sillajuku',
    type: 'website',
  },
  twitter: {
    card: 'summary_large_image',
    title: SITE_TITLE,
    description: SITE_DESCRIPTION,
  },
  // Safari's Smart App Banner: "Open" if the app is installed, "Get" if not. Complements
  // IosAppRedirect, which only fires once per session.
  itunes: { appId: '6785741603' },
  // Naver Search Advisor ownership check (2026-11-16). A public token, not
  // a secret -- removing it un-verifies the site in Search Advisor.
  verification: { other: { 'naver-site-verification': '4fdce961fdfeedd0ce54d3d306cfe14916a09153' } },
};

// Site-wide Organization markup (not homepage-only) -- this represents the publisher/brand
// itself, not any one page's content, so it's static and cheap to include everywhere. Feeds
// Google's Knowledge Panel. logo must be genuinely transparent, not just visually square --
// Google renders it on its own white UI chrome, and logo-flower.png (unlike app/icon.png, which
// has the App Store icon's cream background baked in) was confirmed via Pillow to have real
// alpha-transparent corners. Sitelinks Searchbox (WebSite + SearchAction) deliberately omitted --
// confirmed via Google's own docs that this was deprecated Nov 2024 and produces no visible
// result anymore.
const organizationJsonLd = {
  '@context': 'https://schema.org',
  '@type': 'Organization',
  name: 'sillajuku',
  alternateName: '실라주쿠',
  url: 'https://www.sillajuku.com',
  logo: 'https://www.sillajuku.com/logo-flower.png',
  // Official channels. Naver Search Advisor's 연관 채널 only accepts a channel listed here, and
  // Google uses it for the Knowledge Panel. Add new accounts here before registering them there.
  // App Store + YouTube added 2026-12-26: those listings outranked the site for its own name, and
  // sameAs is how Google learns they are the same brand.
  sameAs: [
    'https://www.instagram.com/sillajukukr/',
    'https://apps.apple.com/app/id6785741603',
    'https://www.youtube.com/@sillajuku-music',
  ],
};

export default function RootLayout({ children }: { children: ReactNode }) {
  // The flower glyphs (FlowerGlyph: score flowers, footer) are CSS masks over logo-flower.svg,
  // which the browser only requests once it styles the element, after the scripts run, so they
  // popped in late. Start the download with the page instead; next.config.mjs gives the file a
  // day's cache, so the masks and the logo <img>s all read that one download. (icon-flower.svg
  // only shows in rating controls and menus, so preloading it just drew "unused preload" warnings.)
  ReactDOM.preload('/logo-flower.svg', { as: 'image', type: 'image/svg+xml' });
  return (
    <html lang="en" className={jakarta.variable} suppressHydrationWarning>
      <body className="bg-page text-ink font-sans">
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(organizationJsonLd).replace(/</g, '\\u003c') }}
        />
        <IosAppRedirect />
        <NextTopLoader color="#2979B7" height={2} showSpinner={false} />
        <ThemeProvider>
          <LanguageProvider>
            <PostHogProvider>{children}</PostHogProvider>
          </LanguageProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}
