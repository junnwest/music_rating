import { NextRequest, NextResponse } from 'next/server';
import { revalidatePath } from 'next/cache';
import { createServerClient } from '../../../../lib/supabaseServer';
import { UUID_RE } from '../../../../lib/sj/serverCatalog';

// Called by DB triggers (migration 20261214000001), not by clients. Album pages are cached for
// 7 days and now carry the first page of reviews in their HTML (SEO, 2026-12-14), so a deleted or
// edited review, or one from an account that just went private, would otherwise stay in the
// cached page for up to a week. Every rating write path (web, iOS, account deletion) goes through
// the database, so the refresh is triggered there rather than from each client.
//
//   { releaseGroupId }  a rating on that album was added, edited or deleted
//   { userId }          that account changed visibility or was deactivated: every album it rated
//
// Same shared secret as the push webhook (PUSH_WEBHOOK_SECRET / _app_config.push_webhook_secret),
// so there is no new variable to copy between devices.
export const dynamic = 'force-dynamic';

const MAX_ALBUMS_PER_USER = 2000;

function revalidateAlbum(id: string) {
  // The two cached versions; the bare /album/<id> is a middleware rewrite onto one of them.
  revalidatePath(`/album/${id}/en`);
  revalidatePath(`/album/${id}/ko`);
}

export async function POST(req: NextRequest) {
  const secret = req.headers.get('x-webhook-secret');
  if (!process.env.PUSH_WEBHOOK_SECRET || secret !== process.env.PUSH_WEBHOOK_SECRET) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = (await req.json().catch(() => null)) as { releaseGroupId?: unknown; userId?: unknown } | null;
  const releaseGroupId = typeof body?.releaseGroupId === 'string' ? body.releaseGroupId : null;
  const userId = typeof body?.userId === 'string' ? body.userId : null;

  if (releaseGroupId && UUID_RE.test(releaseGroupId)) {
    revalidateAlbum(releaseGroupId);
    return NextResponse.json({ ok: true, albums: 1 });
  }

  if (userId && UUID_RE.test(userId)) {
    const supabase = createServerClient();
    if (!supabase) return NextResponse.json({ ok: false, reason: 'DB unavailable' }, { status: 503 });
    const { data, error } = await supabase
      .from('ratings')
      .select('release_group_id')
      .eq('user_id', userId)
      .not('release_group_id', 'is', null)
      .limit(MAX_ALBUMS_PER_USER);
    if (error) return NextResponse.json({ ok: false, reason: error.message }, { status: 500 });
    const ids = Array.from(new Set((data ?? []).map((r) => r.release_group_id as string)));
    for (const id of ids) revalidateAlbum(id);
    return NextResponse.json({ ok: true, albums: ids.length });
  }

  return NextResponse.json({ error: 'Missing releaseGroupId or userId' }, { status: 400 });
}
