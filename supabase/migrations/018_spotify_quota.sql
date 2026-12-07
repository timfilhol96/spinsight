-- Run once in Supabase → SQL Editor (after 017). Safe to re-run.

-- Spotify's Development Mode quota is one budget for the whole app, shared by
-- every serverless instance. When Spotify answers 429 (rate limited), the
-- instance that saw it records how long to stay away, so the others skip
-- Spotify too (falling back to the Cover Art Archive, Apple and Discogs)
-- instead of each finding out with another request.
create table if not exists public.service_pauses (
  service text primary key,              -- 'spotify'
  paused_until timestamptz not null,
  updated_at timestamptz not null default now()
);
alter table public.service_pauses enable row level security;

-- When streaming track lengths were last looked up for a release whose
-- Discogs tracklist lacks times. The monthly refresh reuses the lengths it
-- found instead of searching again, and only retries a miss after a while.
alter table public.releases add column if not exists lengths_checked_at timestamptz;

-- Other users' wants for the same release share their artwork lookup.
create index if not exists want_items_release_idx
  on public.want_items (release_id);
