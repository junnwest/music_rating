import { describe, expect, it } from 'vitest';
import { langPath } from './paths';

const ID = '75e899b6-7094-4b88-93b8-09a1029a250d';

describe('langPath', () => {
  it('adds /ko to album and artist links on Korean pages', () => {
    expect(langPath(`/album/${ID}`, 'ko')).toBe(`/album/${ID}/ko`);
    expect(langPath(`/artist/${ID}`, 'ko')).toBe(`/artist/${ID}/ko`);
  });

  it('keeps a track anchor or query after the language', () => {
    expect(langPath(`/album/${ID}#track-abc`, 'ko')).toBe(`/album/${ID}/ko#track-abc`);
    expect(langPath(`/album/${ID}?x=1`, 'ko')).toBe(`/album/${ID}/ko?x=1`);
  });

  it('leaves English links and everything else alone', () => {
    expect(langPath(`/album/${ID}`, 'en')).toBe(`/album/${ID}`);
    expect(langPath('/artist/Radiohead', 'ko')).toBe('/artist/Radiohead');
    expect(langPath(`/album/${ID}/ko`, 'ko')).toBe(`/album/${ID}/ko`);
    expect(langPath('/mix/123', 'ko')).toBe('/mix/123');
    expect(langPath(`/song/${ID}`, 'ko')).toBe(`/song/${ID}`);
  });
});
