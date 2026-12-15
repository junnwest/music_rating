// Badge columns shared by client components (UserBadges) and server code (serverCatalog). Lives
// outside UserBadges.tsx because that file is 'use client', and a server module can't import a
// plain value from a client module.

/** The profile columns the badges read. Every field optional so partial selects still type. */
export interface BadgeFields {
  is_verified?: boolean | null;
  founding_number?: number | null;
  badge_color?: string | null;
  featured_badge?: string | null;
}

/** Comma-separated, for appending to a profiles select / embed. */
export const BADGE_COLUMNS = 'is_verified,founding_number,badge_color,featured_badge';
