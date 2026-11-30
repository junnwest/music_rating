-- Mixtapes rank with albums on the artist page (decided 2026-11-30, display option B).
--
-- 20261125000000 ordered 'mixtape' after EPs. MusicBrainz tags commercially released full-lengths
-- (Coloring Book, If You're Reading This It's Too Late, More Life) as mixtapes, and Spotify / Apple
-- Music file them under Albums, so a lower rank pushed them below EPs. The type itself stays; the
-- row still reads "Mixtape". Web groups them under Albums in ArtistPageClient; iOS lists the RPC's
-- order, so it follows this. Same function as 20261125000000 except the mixtape rank. Idempotent.

create or replace function public.get_artist_release_groups(p_artist_id uuid, lim integer default 500)
returns table(id uuid, title text, artist_display text, cover_url text, native_title text,
              release_group_type text, first_release_date text)
language sql
stable
as $function$
  SELECT u.id, u.title, u.artist_display, u.cover_url,
         u.native_title, u.release_group_type, u.first_release_date
  FROM (
    SELECT rg.id, rg.title, rg.artist_display, rg.cover_url, rg.native_title,
           rg.release_group_type, rg.first_release_date::text, rg.is_official
    FROM release_groups rg
    WHERE rg.primary_artist_id = p_artist_id
    UNION
    SELECT rg.id, rg.title, rg.artist_display, rg.cover_url, rg.native_title,
           rg.release_group_type, rg.first_release_date::text, rg.is_official
    FROM release_groups rg
    JOIN release_group_artists rga ON rga.release_group_id = rg.id
    WHERE rga.artist_id = p_artist_id
    UNION
    SELECT rg.id, rg.title, rg.artist_display, rg.cover_url, rg.native_title,
           rg.release_group_type, rg.first_release_date::text, rg.is_official
    FROM artist_relations ar
    JOIN release_groups rg ON rg.primary_artist_id = ar.related_artist_id
    WHERE ar.artist_id = p_artist_id
    UNION
    SELECT rg.id, rg.title, rg.artist_display, rg.cover_url, rg.native_title,
           rg.release_group_type, rg.first_release_date::text, rg.is_official
    FROM artist_relations ar
    JOIN release_group_artists rga ON rga.artist_id = ar.related_artist_id
    JOIN release_groups rg ON rg.id = rga.release_group_id
    WHERE ar.artist_id = p_artist_id
  ) u
  ORDER BY
    -- Known-unofficial last. NULL is "unknown", so it ranks with official.
    CASE WHEN u.is_official IS FALSE THEN 1 ELSE 0 END,
    CASE lower(coalesce(u.release_group_type, ''))
      WHEN 'album'       THEN 0
      WHEN 'ep'          THEN 1
      WHEN 'mixtape'     THEN 0
      WHEN 'single'      THEN 3
      WHEN 'soundtrack'  THEN 4
      WHEN 'compilation' THEN 5
      WHEN 'live'        THEN 6
      ELSE 7
    END,
    u.first_release_date DESC NULLS LAST
  LIMIT lim;
$function$;

grant execute on function public.get_artist_release_groups(uuid, integer) to anon, authenticated, service_role;
