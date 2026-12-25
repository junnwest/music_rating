import type { Lang } from './index';

const CATALOG_PATH = /^\/(album|artist)\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=$|[?#])/i;

/**
 * An album or artist link in the page's language: `/album/<id>` → `/album/<id>/ko` in Korean
 * (SEO, 2026-12-24). Album and artist pages have a Korean URL that Google indexes (middleware.ts),
 * and links between Korean pages should stay on Korean URLs so crawlers find them and rank them
 * together. English keeps the bare URL, which middleware already serves in the visitor's language.
 * Anything else (name-slug artist URLs, which are noindex; mixes; charts) is returned unchanged.
 */
export function langPath(path: string, lang: Lang): string {
  if (lang !== 'ko') return path;
  const m = CATALOG_PATH.exec(path);
  return m ? `${m[0]}/ko${path.slice(m[0].length)}` : path;
}
