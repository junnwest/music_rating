'use client';

import { User } from 'lucide-react';

const STORAGE_OBJECT = '/storage/v1/object/public/';

/**
 * An avatar resized by Supabase to the size it's drawn at (2x for sharp screens). The iOS app
 * uploads the full photo, so avatars are often 1-2 MB (one was 2.2 MB) for a 36px circle: a
 * resized copy is ~2-5 KB and Supabase's CDN caches it (2026-12-24). Other hosts (Google profile
 * photos) are returned unchanged.
 */
export function avatarSrc(url: string, size: number): string {
  const i = url.indexOf(STORAGE_OBJECT);
  if (i < 0 || !url.includes('.supabase.co/')) return url;
  const px = Math.min(512, Math.round(size * 2));
  const [path, query] = url.slice(i + STORAGE_OBJECT.length).split('?');
  const params = new URLSearchParams(query);
  params.set('width', String(px));
  params.set('height', String(px));
  params.set('resize', 'cover');
  params.set('quality', '75');
  return `${url.slice(0, i)}/storage/v1/render/image/public/${path}?${params}`;
}

/**
 * User avatar with a consistent default -- a gray circle + person silhouette, mirroring iOS's
 * "person.circle.fill" fallback (Color(uiColor: .systemGray3)) -- not a colored circle with the
 * user's initial, which was the web-only convention every avatar render had drifted to.
 */
export default function Avatar({
  url,
  size = 36,
  className = '',
}: {
  url?: string | null;
  size?: number;
  className?: string;
}) {
  return (
    <span
      className={`inline-flex items-center justify-center rounded-full bg-divider overflow-hidden shrink-0 ${className}`}
      style={{ width: size, height: size }}
    >
      {url ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={avatarSrc(url, size)} alt="" loading="lazy" decoding="async" className="w-full h-full object-cover" />
      ) : (
        <User size={Math.round(size * 0.58)} className="text-muted" fill="currentColor" strokeWidth={0} />
      )}
    </span>
  );
}
