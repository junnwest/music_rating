/** One track an album post's author rated on that album (canonical tracklist). */
export interface RatedTrack {
  recordingId: string;
  title: string;
  discNumber: number;
  position: number;
  score: number;
}

/** Cache key for one (author, album) pair. */
export const ratedTracksKey = (userId: string, releaseGroupId: string) => `${userId}:${releaseGroupId}`;

/** Groups `get_post_rated_tracks` rows (migration 20261006000000) by (author, album). Shared by
 *  the browser batcher (postRatedTracks.ts) and the home feed route, which sends them with the
 *  page so feed cards render with their "Rated N tracks" chip already in place. */
export function groupRatedTrackRows(rows: readonly any[]): Record<string, RatedTrack[]> {
  const out: Record<string, RatedTrack[]> = {};
  for (const r of rows) {
    const k = ratedTracksKey(r.user_id, r.release_group_id);
    (out[k] ??= []).push({
      recordingId: r.recording_id,
      title: r.title,
      discNumber: r.disc_number,
      position: r.track_position,
      score: Number(r.score),
    });
  }
  return out;
}
