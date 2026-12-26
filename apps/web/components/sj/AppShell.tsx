'use client';

import { useEffect, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import {
  Home,
  Trophy,
  CirclePlus,
  Sparkles,
  User,
  Settings,
} from 'lucide-react';
import { supabase } from '../../lib/supabaseClient';
import { useLanguage } from '../../lib/i18n';
import { SessionProvider, useSession } from './SessionContext';
import { RatingsProvider } from './RatingsStore';
import { MixTargetProvider } from './MixTargetContext';
import MixDock from './MixDock';
import FlowerGlyph from './FlowerGlyph';
import SearchOmnibox from './SearchOmnibox';
import CursorTip from './CursorTip';
import { AvatarMenu, NotificationsBell } from './HeaderMenus';

/**
 * Desktop-first app shell: persistent left sidebar (nav) + top bar (global
 * search, notifications, avatar). The iOS bottom tab bar translates to the
 * sidebar on ≥md viewports and reappears as a bottom bar on small screens.
 */
/** Runs before first paint: marks <html data-sj-auth="in|out"> by whether supabase-js has a saved
 *  session in localStorage (key `sb-<project>-auth-token`), so the header can show the right
 *  account control before the session is confirmed. */
const AUTH_HINT_SCRIPT =
  "try{document.documentElement.dataset.sjAuth=Object.keys(localStorage).some(function(k){return /^sb-.+-auth-token$/.test(k)})?'in':'out'}catch(e){}";

export default function AppShell({ children }: { children: ReactNode }) {
  return (
    <SessionProvider>
      <RatingsProvider>
        <MixTargetProvider>
          <ShellInner>{children}</ShellInner>
        </MixTargetProvider>
      </RatingsProvider>
    </SessionProvider>
  );
}

function ShellInner({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const { t } = useLanguage();
  const { userId, profile } = useSession();
  const [hasUnread, setHasUnread] = useState(false);

  // Bare pages render without chrome
  const bare = pathname === '/onboarding';

  // A successful shell render clears the chunk-skew reload guard (app/error.tsx)
  useEffect(() => {
    try {
      sessionStorage.removeItem('sj-chunk-reload');
    } catch {
      /* private mode */
    }
  }, []);

  // "Add" = the rate-something flow (discovery + quick-rate), like iOS.
  // Global search lives solely in the top-bar omnibox.
  const nav = [
    { icon: Home, label: t('sj.nav.home'), path: '/' },
    { icon: Trophy, label: t('sj.nav.charts'), path: '/charts' },
    { icon: CirclePlus, label: t('sj.nav.add'), path: '/search' },
    { icon: Sparkles, label: t('sj.nav.taste'), path: '/taste' },
    { icon: User, label: t('sj.nav.profile'), path: '/profile' },
  ];

  // Unread notification dot — mirrors iOS HomeViewModel.refreshNotificationBadge()
  useEffect(() => {
    if (!supabase || !userId) return;
    let cancelled = false;
    (async () => {
      let q = supabase!
        .from('notifications')
        .select('*', { count: 'exact', head: true })
        .eq('user_id', userId);
      const lastSeen = profile?.notifications_last_seen_at;
      if (lastSeen) q = q.gt('created_at', lastSeen);
      const { count } = await q;
      if (!cancelled) setHasUnread((count ?? 0) > 0);
    })();
    return () => {
      cancelled = true;
    };
  }, [userId, profile?.notifications_last_seen_at, pathname]);

  if (bare)
    return (
      <main className="min-h-screen">
        {children}
        <CursorTip />
      </main>
    );

  const isActive = (path: string) =>
    path === '/' ? pathname === '/' : pathname.startsWith(path);

  // The session is only known once JS runs, so the header used to guess "signed in" (an empty
  // avatar circle) and then flip to "Log in" for everyone else. AUTH_HINT_SCRIPT marks <html>
  // with whether a saved session exists before first paint; until the session is known, CSS
  // shows the matching control from that hint (see `hintIn` and the Log in links).
  const known = userId !== undefined;
  const hintIn = known ? '' : 'hidden [html[data-sj-auth=in]_&]:contents';

  return (
    <div className="min-h-screen flex">
      <script dangerouslySetInnerHTML={{ __html: AUTH_HINT_SCRIPT }} />
      {/* ── Sidebar (≥md) — App Store-style: logo, in-sidebar search, nav ── */}
      <aside className="hidden md:flex sticky top-0 h-screen w-[264px] shrink-0 flex-col border-r border-divider bg-page">
        <Link href="/" className="flex items-center gap-2.5 px-5 pt-5 pb-4">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/logo-flower.svg" crossOrigin="anonymous" alt="" className="w-7 h-7" />
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/logo-text.svg" alt="sillajuku" className="h-[15px] dark:invert" />
        </Link>
        <div className="px-3 pb-3">
          <SearchOmnibox fullWidth />
        </div>
        <nav className="flex flex-col gap-1 px-3 flex-1">
          {nav.map(({ icon: Icon, label, path }) => (
            <Link
              key={path}
              href={path}
              className={`flex items-center gap-3 px-3 py-2.5 rounded-xl text-[14px] transition ${
                isActive(path)
                  ? 'bg-accent-soft text-accent-deep font-semibold'
                  : 'text-mid hover:bg-surface hover:text-ink font-medium'
              }`}
            >
              <Icon size={19} strokeWidth={isActive(path) ? 2.2 : 1.8} />
              {label}
            </Link>
          ))}
        </nav>
        <div className="px-3 pb-4">
          <Link
            href="/settings"
            className={`flex items-center gap-3 px-3 py-2.5 rounded-xl text-[14px] transition ${
              isActive('/settings')
                ? 'bg-accent-soft text-accent-deep font-semibold'
                : 'text-mid hover:bg-surface hover:text-ink font-medium'
            }`}
          >
            <Settings size={19} strokeWidth={isActive('/settings') ? 2.2 : 1.8} />
            {t('sj.nav.settings')}
          </Link>

          {/* Account rail — notifications + profile menu live here now that the
              desktop top bar is gone. */}
          <div className="mt-2 pt-2 border-t border-divider flex items-center gap-1">
            {userId !== null && (
              <div className={hintIn || 'contents'}>
                <div className="min-w-0 flex-1">
                  <AvatarMenu variant="sidebar" />
                </div>
                <NotificationsBell variant="sidebar" hasUnread={hasUnread} />
              </div>
            )}
            {userId !== null && known ? null : (
              <Link
                href="/login"
                className={`${known ? 'flex' : 'hidden [html[data-sj-auth=out]_&]:flex'} flex-1 items-center justify-center px-3 py-2.5 rounded-xl bg-accent text-white text-[14px] font-semibold hover:opacity-90 transition`}
              >
                {t('sj.nav.logIn')}
              </Link>
            )}
          </div>
        </div>
      </aside>

      {/* ── Main column ── */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Top bar — mobile only. On desktop the sidebar carries search, nav,
            notifications, and the profile menu, so there's no top bar at all. */}
        <header className="md:hidden sticky top-0 z-40 flex items-center gap-3 px-4 h-[56px] bg-page/90 backdrop-blur border-b border-divider">
          <Link href="/" className="flex items-center">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/logo-flower.svg" crossOrigin="anonymous" alt="sillajuku" className="w-7 h-7" />
          </Link>
          <div className="flex-1 flex">
            <SearchOmnibox />
          </div>
          <div className="flex items-center gap-1.5">
            <NotificationsBell hasUnread={hasUnread} />
            {userId !== null && (
              <div className={hintIn || 'contents'}>
                <AvatarMenu />
              </div>
            )}
            {userId !== null && known ? null : (
              <Link
                href="/login"
                className={`${known ? 'inline-block' : 'hidden [html[data-sj-auth=out]_&]:inline-block'} px-3.5 py-1.5 rounded-[10px] bg-accent text-white text-[13px] font-semibold hover:opacity-90 transition`}
              >
                {t('sj.nav.logIn')}
              </Link>
            )}
          </div>
        </header>

        {/* data-dock-main: the Mix Dock measures this page's container to push it only as far as needed. */}
        {/* min-h-screen on desktop: while a page is still loading it is short, and the footer
            showed mid-screen until the content pushed it down (a layout shift on every page). */}
        <main data-dock-main className="flex-1 pb-20 md:pb-0 md:min-h-screen">{children}</main>

        <footer className="hidden md:flex items-center gap-4 px-6 py-5 border-t border-divider text-[12px] text-muted">
          <span className="inline-flex items-center gap-1.5">
            <FlowerGlyph size={11} className="text-muted" /> sillajuku
          </span>
          <Link href="/terms" className="hover:text-ink transition">
            {t('sj.footer.terms')}
          </Link>
          <Link href="/privacy" className="hover:text-ink transition">
            {t('sj.footer.privacy')}
          </Link>
          <Link href="/help" className="hover:text-ink transition">
            {t('sj.footer.help')}
          </Link>
        </footer>
      </div>

      {/* ── Mix Dock (≥md, save-relevant pages only) ── */}
      <MixDock />

      <CursorTip />

      {/* ── Bottom bar (<md) ── */}
      <nav className="md:hidden fixed bottom-0 inset-x-0 z-40 flex items-stretch bg-page/95 backdrop-blur border-t border-divider">
        {nav.map(({ icon: Icon, label, path }) => (
          <Link
            key={path}
            href={path}
            className={`flex-1 flex flex-col items-center gap-0.5 py-2 text-[9px] font-semibold ${
              isActive(path) ? 'text-accent' : 'text-muted'
            }`}
          >
            <Icon size={21} strokeWidth={isActive(path) ? 2.2 : 1.8} />
            {label}
          </Link>
        ))}
      </nav>
    </div>
  );
}
