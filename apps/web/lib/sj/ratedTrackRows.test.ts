import { describe, expect, it } from 'vitest';
import { groupRatedTrackRows, ratedTracksKey } from './ratedTrackRows';

describe('groupRatedTrackRows', () => {
  it('groups get_post_rated_tracks rows by author and album, keeping row order', () => {
    const row = (user_id: string, release_group_id: string, recording_id: string, track_position: number) => ({
      user_id, release_group_id, recording_id, title: `t-${recording_id}`, disc_number: 1, track_position, score: '8.5',
    });
    const out = groupRatedTrackRows([row('u1', 'a1', 'r1', 1), row('u2', 'a1', 'r9', 4), row('u1', 'a1', 'r2', 2)]);
    expect(Object.keys(out).sort()).toEqual([ratedTracksKey('u1', 'a1'), ratedTracksKey('u2', 'a1')]);
    expect(out[ratedTracksKey('u1', 'a1')].map((t) => t.recordingId)).toEqual(['r1', 'r2']);
    expect(out[ratedTracksKey('u1', 'a1')][0]).toEqual({ recordingId: 'r1', title: 't-r1', discNumber: 1, position: 1, score: 8.5 });
  });
  it('returns an empty map for no rows', () => {
    expect(groupRatedTrackRows([])).toEqual({});
  });
});
