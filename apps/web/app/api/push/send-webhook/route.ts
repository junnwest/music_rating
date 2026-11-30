import { NextRequest, NextResponse } from 'next/server';
import { createServerClient } from '../../../../lib/supabaseServer';
import { sendPushNotification } from '../../../../lib/apns';
import { preferHangulName } from '../../../../lib/sj/display';

// Called by the notifications-table DB trigger (migration 20260703000002).
// Not meant to be called directly by clients.
export async function POST(req: NextRequest) {
  const secret = req.headers.get('x-push-secret');
  if (!process.env.PUSH_WEBHOOK_SECRET || secret !== process.env.PUSH_WEBHOOK_SECRET) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = await req.json().catch(() => null);
  const notificationId = body?.notificationId;
  if (!notificationId) return NextResponse.json({ error: 'Missing notificationId' }, { status: 400 });

  const supabase = createServerClient();
  if (!supabase) return NextResponse.json({ ok: false, reason: 'DB unavailable' });

  const { data: notification } = await supabase
    .from('notifications')
    .select('user_id, actor_id, type, rating_id')
    .eq('id', notificationId)
    .maybeSingle();

  if (!notification) return NextResponse.json({ ok: false, reason: 'Notification not found' });

  const { data: recipient } = await supabase
    .from('profiles')
    .select('push_token')
    .eq('id', notification.user_id)
    .maybeSingle();

  if (!recipient?.push_token) return NextResponse.json({ ok: false, reason: 'No push token' });

  // Follows and follow requests: at most one push per person per 24 h (migration 20261129000000),
  // so follow-unfollow or request-cancel loops can't spam someone. The notification row itself
  // still appears. If the log table isn't there yet, the lookup errors and the push goes out.
  if ((notification.type === 'follow' || notification.type === 'follow_request') && notification.actor_id) {
    const { data: last } = await supabase
      .from('follow_push_log')
      .select('pushed_at')
      .eq('user_id', notification.user_id)
      .eq('actor_id', notification.actor_id)
      .maybeSingle();
    if (last && Date.now() - new Date(last.pushed_at).getTime() < 24 * 60 * 60 * 1000) {
      return NextResponse.json({ ok: false, reason: 'Follow push cooldown' });
    }
    await supabase
      .from('follow_push_log')
      .upsert({ user_id: notification.user_id, actor_id: notification.actor_id, pushed_at: new Date().toISOString() });
  }

  const { data: actor } = notification.actor_id
    ? await supabase.from('profiles').select('username').eq('id', notification.actor_id).maybeSingle()
    : { data: null };
  const actorName = actor?.username ?? 'Someone';

  // ratings key on release_group_id (renovation 20260624). This used to embed
  // `releases(title)`, a relationship ratings doesn't have: the query errored,
  // the error was ignored, and every like/comment push said just "liked your
  // rating" with no album (until 2026-10-09). Same title rule as iOS's
  // displayTitle: Hangul native title when there is one.
  let releaseTitle: string | null = null;
  if (notification.rating_id) {
    const { data: rating, error } = await supabase
      .from('ratings')
      .select('release_groups(title, native_title)')
      .eq('id', notification.rating_id)
      .maybeSingle();
    if (error) console.error('[push] album lookup failed:', error.message);
    const rg = (rating as any)?.release_groups;
    releaseTitle = rg?.title ? preferHangulName(rg.title, rg.native_title) : null;
  }

  const messages: Record<string, string> = {
    like: releaseTitle ? `${actorName} liked your rating of ${releaseTitle}` : `${actorName} liked your rating`,
    comment: releaseTitle ? `${actorName} commented on your rating of ${releaseTitle}` : `${actorName} commented on your rating`,
    follow: `${actorName} started following you`,
    follow_request: `${actorName} requested to follow you`,
    follow_accept: `${actorName} accepted your follow request`,
    // Post notifications from accounts you follow (migration 20261017000000).
    following_rating: releaseTitle ? `${actorName} rated ${releaseTitle}` : `${actorName} rated an album`,
    following_comment: releaseTitle
      ? `${actorName} commented on a rating of ${releaseTitle}`
      : `${actorName} left a comment`,
  };
  const body_ = messages[notification.type] ?? `${actorName} interacted with your activity`;

  await sendPushNotification(recipient.push_token, 'sillajuku', body_);

  return NextResponse.json({ ok: true });
}
