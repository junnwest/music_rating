'use client';

import Link from 'next/link';
import Cover from './Cover';
import { useLanguage } from '../../lib/i18n';
import { langPath } from '../../lib/i18n/paths';
import type { SimilarAlbum } from '../../lib/sj/similarAlbums';

/** The album page's "Similar Albums" grid (data from lib/sj/similarAlbums.ts, rendered on the server). */
export default function SimilarAlbums({ albums }: { albums: SimilarAlbum[] }) {
  const { t, lang } = useLanguage();
  if (!albums.length) return null;
  return (
    <section className="mt-6">
      <h2 className="text-[11px] font-semibold tracking-[0.06em] uppercase text-muted mb-2 px-1">
        {t('sj.album.similarAlbums')}
      </h2>
      <ul className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        {albums.map((a) => (
          <li key={a.id}>
            <Link href={langPath(`/album/${a.id}`, lang)} className="group block">
              <Cover url={a.coverUrl} alt={`${a.title} — ${a.artist}`} className="w-full aspect-square" />
              <span className="mt-1.5 block text-[13px] font-medium text-ink truncate group-hover:underline">{a.title}</span>
              <span className="block text-[12px] text-muted truncate">
                {a.artist}{a.year ? ` · ${a.year}` : ''}
              </span>
              {a.tags.length > 0 && <span className="block text-[11px] text-muted/80 truncate">{a.tags.join(', ')}</span>}
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
