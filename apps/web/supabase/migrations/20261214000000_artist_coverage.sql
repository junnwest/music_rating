-- Per-artist completeness score against Deezer (2026-12-14).
--
-- Why: gaps were found only when Jun stumbled on them (J-Tong, 최성, Uneducated Kid, D-Hack 4 of 41).
-- Every fallback lane has its own selector (country = 'KR', hot/active tier, a name match), and an artist
-- that fails a selector is never looked at, silently. This table measures the gap directly for every
-- artist so the pipeline works the biggest gaps first, whatever the artist's country or tier.
-- Written by scripts/coverage.ts (the `coverage` and `gaps` pipeline lanes). Service-role only.
--
-- Idempotent: safe to re-run.

create table if not exists public.artist_coverage (
  artist_id        uuid primary key references public.artists(id) on delete cascade,
  status           text not null,          -- scored | unproven | unresolved | no-base
  deezer_artist_id bigint,
  streaming_count  int,                    -- Deezer releases considered (albums, EPs, singles; no live/compilations)
  held_count       int,                    -- groups on the artist's page (primary + credited)
  missing_count    int,                    -- Deezer albums/EPs we don't hold
  missing_singles  int,                    -- Deezer singles we don't hold
  gap_score        int,                    -- 3 x missing_count + missing_singles: the order the gaps lane works in
  missing          jsonb,                  -- [{title, date, type}] (up to 60)
  checked_at       timestamptz not null default now(),
  backfill_at      timestamptz,            -- last gap backfill attempt
  backfill_result  text
);

alter table public.artist_coverage add column if not exists gap_score int; -- for tables created before the column
drop index if exists public.artist_coverage_gap_idx;
create index artist_coverage_gap_idx on public.artist_coverage (gap_score desc) where status = 'scored';
create index if not exists artist_coverage_checked_idx on public.artist_coverage (checked_at);

alter table public.artist_coverage enable row level security;
-- No policies: only the service role (pipeline) reads or writes it.

-- Korean-scene flag (country KR, native language ko, or Hangul in a name/alias/title): the gaps lane
-- works these first. Sorting by gap size alone puts classical performers (huge Deezer catalogs) ahead
-- of the app's audience.
alter table public.artist_coverage add column if not exists korean boolean not null default false;
drop index if exists public.artist_coverage_gap_idx;
create index artist_coverage_gap_idx on public.artist_coverage (korean desc, gap_score desc) where status = 'scored';
