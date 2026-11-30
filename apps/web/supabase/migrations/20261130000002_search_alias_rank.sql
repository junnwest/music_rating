-- Search: aliases rank like names; credit-only rows rank below real artists (2026-11-30).
--
-- "rose" did not find ROSÉ: normalize_text keeps diacritics. mb-ingest now stores accent-free aliases
-- (foldAccents; backfill-folded-aliases.ts wrote 7,880), so the alias matched, but only the exact-match
-- term looked at aliases. The prefix (+500) and word-similarity (+1000) bonuses read the name alone,
-- so ROSÉ ranked 10th, behind seven "Rose" rows that hold no release of their own (credited only).
-- Same for performance names (한국사람 → 최성) and romanizations. Now: both bonuses also read aliases,
-- and an artist with no primary release loses 800, so a credit-only stub can't outrank a real artist
-- of the same name. Otherwise identical to the live function. CREATE OR REPLACE: idempotent.

CREATE OR REPLACE FUNCTION public.search_artists(q text, lim integer DEFAULT 10)
 RETURNS TABLE(id uuid, name text, name_native text, genres text, popularity integer, cover_url text, release_count bigint, aliases text[], score double precision)
 LANGUAGE sql
 STABLE
AS $function$
  WITH nq AS (SELECT normalize_text(q) AS qn, lower(btrim(q)) AS ql),
  candidates AS (
    SELECT a.id FROM artists a, nq
    WHERE nq.qn <> '' AND normalize_text(a.name) LIKE '%' || nq.qn || '%'
    UNION
    SELECT a.id FROM artists a, nq
    WHERE nq.qn <> '' AND normalize_text(a.name_native) LIKE '%' || nq.qn || '%'
    UNION
    SELECT a.id FROM artists a, nq
    WHERE nq.qn <> '' AND normalize_text(a.name_phonetic_ko) LIKE '%' || nq.qn || '%'
    UNION
    SELECT al.artist_id AS id FROM artist_aliases al, nq
    WHERE nq.qn <> '' AND normalize_text(al.alias) LIKE '%' || nq.qn || '%'
    UNION
    SELECT a.id FROM artists a, nq
    WHERE nq.qn <> '' AND nq.ql <% lower(a.name)
    UNION
    -- Misspelling tolerance. `%` uses similarity_threshold (0.3) rather than `<%`'s
    -- word_similarity_threshold (0.6), which is what excluded "kid kudi" -> "Kid Cudi" at 0.545.
    SELECT a.id FROM artists a, nq
    WHERE nq.qn <> '' AND length(nq.ql) >= 4 AND lower(a.name) % nq.ql
  )
  SELECT a.id, a.name, a.name_native, a.genres, a.popularity, a.cover_url,
         (SELECT count(*) FROM release_groups rg WHERE rg.primary_artist_id = a.id) AS release_count,
         ARRAY(SELECT al.alias FROM artist_aliases al WHERE al.artist_id = a.id LIMIT 25) AS aliases,
         (
            CASE WHEN normalize_text(a.name) = nq.qn
                   OR normalize_text(a.name_native) = nq.qn
                   OR normalize_text(a.name_phonetic_ko) = nq.qn
                   OR EXISTS (
                        SELECT 1 FROM artist_aliases al
                        WHERE al.artist_id = a.id AND normalize_text(al.alias) = nq.qn
                      ) THEN 10000 ELSE 0 END
          + CASE WHEN normalize_text(a.name) LIKE nq.qn || '%'
                   OR EXISTS (SELECT 1 FROM artist_aliases al
                              WHERE al.artist_id = a.id AND normalize_text(al.alias) LIKE nq.qn || '%')
                 THEN 500 ELSE 0 END
          + CASE WHEN normalize_text(a.name_phonetic_ko) LIKE nq.qn || '%' THEN 400 ELSE 0 END
          + GREATEST(
              word_similarity(nq.ql, lower(a.name)),
              coalesce(word_similarity(nq.ql, lower(a.name_native)), 0),
              coalesce((SELECT max(word_similarity(nq.ql, lower(al.alias)))
                          FROM artist_aliases al WHERE al.artist_id = a.id), 0)
            ) * 1000
          -- Catalogue depth. Breaks the flat tie that let empty credit stubs outrank real artists.
          + LEAST((SELECT count(*) FROM release_groups rg WHERE rg.primary_artist_id = a.id), 60) * 25
          + coalesce(a.popularity, 0)
          -- Credit-only rows (no release of their own) below real artists of the same name.
          - CASE WHEN EXISTS (SELECT 1 FROM release_groups rg WHERE rg.primary_artist_id = a.id) THEN 0 ELSE 800 END
         ) AS score
  FROM candidates c
  JOIN artists a ON a.id = c.id
  CROSS JOIN nq
  WHERE EXISTS (SELECT 1 FROM release_groups rg WHERE rg.primary_artist_id = a.id)
     OR EXISTS (SELECT 1 FROM release_group_artists rga WHERE rga.artist_id = a.id)
  ORDER BY score DESC
  LIMIT lim;
$function$;
