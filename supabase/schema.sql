-- Spinsight schema. Paste into Supabase → SQL Editor → Run.
-- Safe to re-run: every statement is idempotent.
--
-- Access model: RLS is enabled on every table with NO policies, so the public
-- (anon/publishable) key can read nothing. The app only talks to the database
-- from server functions using the secret key, and checks the session itself.

create extension if not exists pgcrypto;

-- One row per person who signed in with Discogs.
create table if not exists public.users (
  id uuid primary key default gen_random_uuid(),
  discogs_id bigint not null unique,
  discogs_username text not null unique,
  display_name text,
  avatar_url text,
  -- Discogs OAuth access token. These don't expire; never sent to the browser.
  oauth_token text not null,
  oauth_token_secret text not null,
  is_public boolean not null default true,
  preferred_currency text,                -- ISO code for displaying values/prices
  secondary_currency text,                -- shown small beside amounts
  share_listening boolean not null default true, -- friends see what you're spinning
  collection_value jsonb,
  last_synced_at timestamptz,
  created_at timestamptz not null default now()
);

-- Discogs release metadata, shared between users who own the same pressing.
create table if not exists public.releases (
  id bigint primary key,                  -- Discogs release id
  master_id bigint,
  title text not null,
  artist_display text not null,
  artists jsonb not null default '[]',    -- [{id, name, anv, join}]
  year int,
  genres text[] not null default '{}',
  styles text[] not null default '{}',
  labels jsonb not null default '[]',     -- [{id, name, catno}]
  formats jsonb not null default '[]',    -- raw Discogs formats
  vinyl_look jsonb,                       -- parsed colour variant, see src/lib/vinyl-color.ts
  cover_image text,
  thumb text,
  -- Filled by enrichment (one /releases/{id} call each):
  country text,
  released text,
  community_have int,
  community_want int,
  community_rating numeric(3, 2),
  lowest_price numeric(10, 2),
  num_for_sale int,
  tracklist jsonb,
  duration_sec int,
  duration_source text,                   -- 'discogs' | 'spotify' | 'itunes'
  original_year int,                      -- year of the Discogs master (first release)
  price_currency text,                    -- currency of lowest_price (USD)
  artwork_url text,                       -- clean cover from Spotify/Apple, if found
  artwork_thumb text,
  artwork_source text,
  artwork_checked_at timestamptz,
  album_artwork_url text,                 -- the regular album's cover (differs for editions)
  album_artwork_thumb text,
  is_special_edition boolean not null default false,
  details_version int not null default 0, -- see DETAILS_VERSION in sync.server.ts
  lengths_checked_at timestamptz,         -- streaming track lengths last looked up (Discogs had none)
  enriched_at timestamptz,
  updated_at timestamptz not null default now()
);

-- Spotify lookups per Discogs artist, cached so each artist is searched once.
create table if not exists public.artists (
  discogs_id bigint primary key,
  name text not null,
  spotify_id text,
  spotify_genres text[] not null default '{}',
  image_url text,
  popularity int,
  looked_up_at timestamptz not null default now()
);

-- A copy of a release in someone's collection (Discogs "instance").
create table if not exists public.collection_items (
  instance_id bigint primary key,
  user_id uuid not null references public.users (id) on delete cascade,
  release_id bigint not null references public.releases (id),
  folder_id bigint,
  rating smallint,
  date_added timestamptz,
  cover_url text,                         -- cover chosen by hand for this copy
  cover_thumb text,
  disc_photo jsonb,                       -- photo used as the disc + crop circle
  disc_colors text[],                     -- colours sampled from that circle
  price_paid numeric(10, 2) check (price_paid >= 0), -- typed in by the owner, owner-only
  price_paid_currency text,
  purchased_on date,                      -- when the owner bought it; stands in for date_added
  notes text check (char_length(notes) <= 2000), -- the owner's own notes, owner-only
  created_at timestamptz not null default now()
);
create index if not exists collection_items_user_idx on public.collection_items (user_id);
create index if not exists collection_items_release_idx on public.collection_items (release_id);

-- "I'm playing this" log. Powers most-played / dust-collector stats and keeps
-- the picker from repeating itself.
create table if not exists public.plays (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users (id) on delete cascade,
  release_id bigint not null references public.releases (id),
  played_at timestamptz not null default now(),
  source text not null default 'manual' check (source in ('manual', 'picker')),
  ended_at timestamptz,                   -- "Done" pressed, or the next record started
  context jsonb
);
create index if not exists plays_user_played_idx on public.plays (user_id, played_at desc);

-- One-way follows. followee_id is null while the username isn't on Spinsight
-- yet; it's filled in when they first sign in.
create table if not exists public.follows (
  follower_id uuid not null references public.users (id) on delete cascade,
  followee_username text not null,
  followee_id uuid references public.users (id) on delete cascade,
  created_at timestamptz not null default now()
);
create unique index if not exists follows_pair_idx
  on public.follows (follower_id, lower(followee_username));
create index if not exists follows_followee_idx on public.follows (followee_id);
create index if not exists follows_pending_idx
  on public.follows (lower(followee_username)) where followee_id is null;

-- A friend's emoji on a spin (one per person per play).
create table if not exists public.play_reactions (
  play_id uuid not null references public.plays (id) on delete cascade,
  user_id uuid not null references public.users (id) on delete cascade,
  emoji text not null,
  created_at timestamptz not null default now(),
  primary key (play_id, user_id)
);

-- Mirror of each user's Discogs wantlist, refreshed with every sync.
create table if not exists public.want_items (
  user_id uuid not null references public.users (id) on delete cascade,
  release_id bigint not null,
  master_id bigint,
  title text not null,
  artist_display text not null,
  year int,
  thumb text,
  cover_image text,
  vinyl_look jsonb,                       -- parsed colour variant, as on releases
  artists jsonb,                          -- raw Discogs artists, for the artwork search
  formats jsonb,                          -- raw Discogs formats, for the edition check
  artwork_url text,                       -- clean album artwork, as on releases
  artwork_thumb text,
  artwork_checked_at timestamptz,
  date_added timestamptz,
  primary key (user_id, release_id)
);
create index if not exists want_items_master_idx on public.want_items (master_id);
create index if not exists want_items_release_idx on public.want_items (release_id);

-- MusicBrainz / Wikidata lookups per record (IDs, exact Wikipedia titles,
-- awards, certifications, rating), shared by every pressing of a master. Stale after 14 days.
create table if not exists public.record_facts_cache (
  discogs_key text primary key check (discogs_key ~ '^(master|release):[0-9]+$'), -- "master:21491"
  mbid text,                       -- MusicBrainz release group
  wikidata_qid text,
  original_lang text,              -- the album's language, when its article isn't English: "fr"
  original_title text,
  enwiki_title text,
  frwiki_title text,
  external_praise jsonb not null default '{}'::jsonb, -- { awards, certifications, musicbrainzRating }
  fetched_at timestamptz not null default now()
);

-- A record's finished liner notes for the listening room, shared by every
-- user. Shown for 30 days, refreshed in the background once a day old.
create table if not exists public.liner_notes_cache (
  release_id bigint primary key,   -- Discogs release
  notes jsonb not null,
  fetched_at timestamptz not null default now()
);

-- How long to leave a rate-limited API alone, shared by every server
-- instance: 'spotify' after a 429 (see migration 018).
create table if not exists public.service_pauses (
  service text primary key,
  paused_until timestamptz not null,
  updated_at timestamptz not null default now()
);

create table if not exists public.sync_runs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users (id) on delete cascade,
  trigger text not null default 'manual' check (trigger in ('manual', 'cron', 'signup', 'visit')),
  status text not null default 'running' check (status in ('running', 'ok', 'error')),
  items_total int,
  items_added int,
  items_removed int,
  full_walk boolean not null default false, -- walked the whole collection, not stopped early
  error text,
  started_at timestamptz not null default now(),
  finished_at timestamptz
);
create index if not exists sync_runs_user_idx on public.sync_runs (user_id, started_at desc);

alter table public.users enable row level security;
alter table public.releases enable row level security;
alter table public.artists enable row level security;
alter table public.collection_items enable row level security;
alter table public.plays enable row level security;
alter table public.sync_runs enable row level security;
alter table public.follows enable row level security;
alter table public.play_reactions enable row level security;
alter table public.want_items enable row level security;
alter table public.record_facts_cache enable row level security;
alter table public.liner_notes_cache enable row level security;
alter table public.service_pauses enable row level security;

-- Covers and disc photos added from a link (see migration 014).
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('covers', 'covers', true, 5242880, array['image/jpeg'])
on conflict (id) do nothing;
