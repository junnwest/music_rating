-- Permanent copies of slow cover art (2026-12-24).
--
-- ~80% of covers are Cover Art Archive URLs, which redirect to archive.org and take 2-4 s each.
-- /api/img used to rely only on Vercel's CDN cache, which every deployment empties (each deploy
-- gets a fresh cache key), so most covers were slow again after every push. The proxy now saves
-- each cover here the first time it fetches it and serves this copy from then on.
--
-- Public bucket: objects are read through their public URL, which needs no policy. No select
-- policy on purpose, so nobody can list the bucket through the API. Only the server writes, with
-- the service role key, which bypasses RLS, so there are no insert/update policies either.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('covers', 'covers', true, 5242880, array['image/jpeg', 'image/png', 'image/webp', 'image/gif'])
on conflict (id) do nothing;
