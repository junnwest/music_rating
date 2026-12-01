-- Mixtape as a release-group type (decided 2026-11-24).
--
-- MusicBrainz tags mixtapes with the "Mixtape/Street" secondary type, but the catalogue had no type
-- for them, so they showed as albums or EPs (Swings' Fire Mixtape / Like Water Mixtape, Sik-K,
-- Leellamarz; found by the 2026-11-24 web audit). mb-ingest now maps the tag to 'mixtape';
-- scripts/backfill-mixtape-type.ts re-types existing rows.
--
-- Idempotent: drop-then-create, safe to re-run on either device.

alter table public.release_groups drop constraint if exists release_groups_type_check;
alter table public.release_groups add constraint release_groups_type_check
  check (release_group_type = any (array['album','ep','mixtape','single','compilation','live','soundtrack','other']));

-- Discography: same as 20261011000006, with 'mixtape' ordered after EPs.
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
      WHEN 'mixtape'     THEN 2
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
