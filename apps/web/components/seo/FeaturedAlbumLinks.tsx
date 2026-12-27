import Link from 'next/link';
import { ChevronDown } from 'lucide-react';
import { featuredAlbums } from '../../lib/seo/featuredAlbums';
import { getServerLang } from '../../lib/i18n/server';

// Server-rendered album directory (2026-12-26). The homepage and charts load their albums in the
// browser, so without this block the HTML search engines read links to no album at all (see
// lib/seo/featuredAlbums.ts). Plain <a> links, visible to everyone: an honest "browse albums"
// list rather than hidden crawler-only markup. Collapsed by default (<details>): the links stay in
// the HTML, so crawlers still read them, but the page bottom stays quiet.
export default async function FeaturedAlbumLinks({ limit = 120 }: { limit?: number }) {
  const albums = (await featuredAlbums()).slice(0, limit);
  if (!albums.length) return null;
  const ko = getServerLang() === 'ko';
  return (
    <nav aria-label={ko ? '앨범 둘러보기' : 'Browse albums'} className="max-w-3xl mx-auto px-4 pt-10 pb-8">
      <details className="group">
        <summary className="inline-flex items-center gap-1 cursor-pointer select-none list-none [&::-webkit-details-marker]:hidden text-[13px] font-semibold text-muted hover:text-ink">
          <h2>{ko ? '앨범 둘러보기' : 'Browse albums'}</h2>
          <ChevronDown aria-hidden size={14} className="transition-transform group-open:rotate-180" />
        </summary>
        <ul className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[12px] text-muted leading-relaxed">
          {albums.map((a) => (
            <li key={a.id}>
              <Link href={`/album/${a.id}`} prefetch={false} className="hover:text-ink hover:underline">
                {a.title} <span className="opacity-70">· {a.artist}</span>
              </Link>
            </li>
          ))}
        </ul>
      </details>
    </nav>
  );
}
