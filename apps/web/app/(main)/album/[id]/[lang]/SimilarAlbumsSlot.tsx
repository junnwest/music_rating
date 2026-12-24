import { createClient } from '@supabase/supabase-js';
import SimilarAlbums from '../../../../../components/sj/SimilarAlbums';
import { similarAlbums, type SimilarAlbum } from '../../../../../lib/sj/similarAlbums';

const TIMEOUT_MS = 6000;

/**
 * Server half of "Similar Albums": computed while the page renders (inside a Suspense boundary, so the
 * rest of the page doesn't wait on it) and cached with the page by ISR, so crawlers get it in the HTML.
 * Optional content: on an error or after TIMEOUT_MS it renders nothing rather than failing the page.
 */
export default async function SimilarAlbumsSlot({ id, lang }: { id: string; lang: 'en' | 'ko' }) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !key) return null;
  const db = createClient(url, key, { auth: { persistSession: false } });
  let albums: SimilarAlbum[] = [];
  try {
    albums = await Promise.race([
      similarAlbums(db, id, { lang }),
      new Promise<SimilarAlbum[]>((_, reject) => setTimeout(() => reject(new Error('timeout')), TIMEOUT_MS)),
    ]);
  } catch (error) {
    console.error('[similarAlbums]', id, error instanceof Error ? error.message : error);
    return null;
  }
  return <SimilarAlbums albums={albums} />;
}
