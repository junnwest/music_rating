import { NextRequest, NextResponse } from 'next/server';
import { createServerClient } from '../../../../../lib/supabaseServer';
import { getAuthedUserId } from '../../../../../lib/authGuard';
import { rateLimit } from '../../../../../lib/rateLimit';
import { cacheGet, cacheSet } from '../../../../../lib/cache';
import { kstDay, loadIfYouLike, loadRateLater, type HomeModules, type IfYouLikeModule } from '../../../../../lib/feed/modules';

// GET /api/feed/home/modules → HomeModules. The personal cards the web Home
// slots between Explore reviews (lib/feed/modules.ts). Signed-in only.
// Separate from /api/feed/home on purpose: the iOS app decodes that route's
// entries, and new entry kinds there would reach it before it knows them.
//
// Reads only the viewer's own ratings and Listen Later plus public catalog
// rows, through the service role like the taste map's nearby route.
// ifYouLike is cached per user per KST day (one nearby lookup is the slow
// part); rateLater is read live so a fresh rating drops it at once.
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

const IF_YOU_LIKE_TTL = 6 * 3600;

export async function GET(req: NextRequest) {
  const limited = await rateLimit(req, 'home-modules', 30, 60);
  if (limited) return limited;
  const headers = { 'Cache-Control': 'private, no-store', Vary: 'Authorization' };
  const userId = await getAuthedUserId(req.headers.get('Authorization'));
  if (!userId) return NextResponse.json({ error: 'unauthorized' }, { status: 401, headers });
  const db = createServerClient();
  if (!db) return NextResponse.json({ error: 'not configured' }, { status: 503, headers });

  const day = kstDay();
  const key = `home:modules:iyl:v1:${userId}:${day}`;

  // Each module fails on its own: one broken card never hides the other.
  const ifYouLike = (async (): Promise<IfYouLikeModule | null> => {
    const hit = await cacheGet<{ v: IfYouLikeModule | null }>(key);
    if (hit) return hit.v;
    const v = await loadIfYouLike(db, userId, day);
    await cacheSet(key, { v }, IF_YOU_LIKE_TTL);
    return v;
  })().catch((e) => {
    console.error('[home-modules] ifYouLike', e);
    return null;
  });
  const rateLater = loadRateLater(db, userId).catch((e) => {
    console.error('[home-modules] rateLater', e);
    return [];
  });

  const body: HomeModules = { ifYouLike: await ifYouLike, rateLater: await rateLater };
  return NextResponse.json(body, { headers });
}
