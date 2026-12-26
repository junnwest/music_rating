import { withSentryConfig } from '@sentry/nextjs';

// Mock mode (.env.mock) points NEXT_PUBLIC_SUPABASE_URL at http://localhost:54321;
// that origin must be in connect-src or the browser blocks every query.
// Production uses https://…supabase.co, so this stays empty there.
const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL ?? '';
const localSupabase = supabaseUrl.startsWith('http://localhost') ? ` ${supabaseUrl}` : '';

const securityHeaders = [
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains; preload' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
  {
    key: 'Content-Security-Policy',
    value: [
      "default-src 'self'",
      "script-src 'self' 'unsafe-eval' 'unsafe-inline' https://us-assets.i.posthog.com",
      "style-src 'self' 'unsafe-inline'",
      // NB: CAA covers redirect coverartarchive.org → archive.org/download →
      // ia…/dn….archive.org — the wildcard is required or browsers block the
      // final hop and covers never render.
      "img-src 'self' data: https://i.scdn.co https://*.scdn.co https://*.supabase.co https://coverartarchive.org https://archive.org https://*.archive.org https://lh3.googleusercontent.com https://*.mzstatic.com https://*.dzcdn.net https://lastfm.freetls.fastly.net",
      "font-src 'self' data:",
      `connect-src 'self' https://*.supabase.co wss://*.supabase.co${localSupabase} https://us.i.posthog.com https://us-assets.i.posthog.com https://app.posthog.com https://*.ingest.sentry.io https://*.ingest.us.sentry.io`,
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    ].join('; '),
  },
];

const nextConfig = {
  webpack: (config) => {
    config.cache = false;
    return config;
  },
  experimental: {
    // og-fonts.ts reads these via node:fs with a path built from a loop
    // variable (not a string literal), which Vercel's build-time file
    // tracer may not follow -- this guarantees the font files ship with
    // the two OG-image routes that call loadJakartaFonts() regardless.
    outputFileTracingIncludes: {
      '/api/daily-question/card': ['./assets/fonts/**'],
      '/profile/[username]': ['./assets/fonts/**'],
    },
  },
  async redirects() {
    return [
      { source: '/@:username', destination: '/profile/:username', permanent: true },
      // iOS feed "Share" linked ratings as /r/<id> until 2026-11-06.
      { source: '/r/:id', destination: '/post/:id', permanent: true },
      // Legacy IA (pre-reconstruction, 2026-07) → current surfaces
      { source: '/rankings/:path*', destination: '/charts', permanent: false },
      { source: '/leaderboard/:path*', destination: '/charts', permanent: false },
      { source: '/my-rankings/:path*', destination: '/profile', permanent: false },
      { source: '/activity', destination: '/', permanent: false },
      { source: '/explore/:path*', destination: '/search', permanent: false },
      { source: '/friends', destination: '/search', permanent: false },
      { source: '/listen-later', destination: '/profile', permanent: false },
      { source: '/collection/:id', destination: '/profile', permanent: false },
      { source: '/genre/:key', destination: '/charts', permanent: false },
    ];
  },
  async headers() {
    return [
      { source: '/(.*)', headers: securityHeaders },
      // The flower SVGs are used as an <img> logo and as CSS masks (FlowerGlyph) on every page.
      // public/ files default to max-age=0, so each use after the first re-checked the file with
      // the server (an extra round trip before the glyph could paint). A day's cache lets them
      // all come from the browser cache; a changed logo still shows within a day.
      {
        source: '/:file(logo-flower|icon-flower).svg',
        headers: [{ key: 'Cache-Control', value: 'public, max-age=86400, stale-while-revalidate=604800' }],
      },
    ];
  },
  images: {
    remotePatterns: [
      { protocol: 'https', hostname: 'i.scdn.co' },
      { protocol: 'https', hostname: '*.scdn.co' },
      { protocol: 'https', hostname: '*.supabase.co' },
      { protocol: 'https', hostname: 'coverartarchive.org' },
      { protocol: 'https', hostname: 'archive.org' },
      { protocol: 'https', hostname: '*.archive.org' },
      { protocol: 'https', hostname: '*.mzstatic.com' },
      { protocol: 'https', hostname: '*.dzcdn.net' },
      { protocol: 'https', hostname: 'lastfm.freetls.fastly.net' },
    ],
  },
};

// Wrapped with Sentry for source-map upload + error monitoring. Build-time upload
// only runs when SENTRY_ORG/SENTRY_PROJECT/SENTRY_AUTH_TOKEN are set; harmless no-op otherwise.
export default withSentryConfig(nextConfig, {
  org: process.env.SENTRY_ORG,
  project: process.env.SENTRY_PROJECT,
  authToken: process.env.SENTRY_AUTH_TOKEN,
  silent: true,
  widenClientFileUpload: true,
  hideSourceMaps: true,
  disableLogger: true,
});
