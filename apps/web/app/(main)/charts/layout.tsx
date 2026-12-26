import type { ReactNode } from 'react';
import FeaturedAlbumLinks from '../../../components/seo/FeaturedAlbumLinks';

// The charts render in the browser, so this server-rendered list is what gives the charts pages
// crawlable /album/ links (see lib/seo/featuredAlbums.ts).
export default function ChartsLayout({ children }: { children: ReactNode }) {
  return (
    <>
      {children}
      <FeaturedAlbumLinks limit={300} />
    </>
  );
}
