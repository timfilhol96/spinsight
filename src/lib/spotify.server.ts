import { env } from '#/lib/env.server'
import { db } from '#/lib/supabase.server'

// Spotify is optional enrichment: artist genres (a second opinion next to
// Discogs styles) and an artist photo. Uses the client-credentials flow, so
// no user ever connects Spotify. Every field is treated as optional because
// Spotify has been trimming what it returns to development-mode apps.

let tokenCache: { token: string; expiresAt: number } | null = null

export async function spotifyAppToken(): Promise<string | null> {
  const creds = env.spotify
  if (!creds) return null
  if (tokenCache && tokenCache.expiresAt > Date.now() + 30_000)
    return tokenCache.token
  const res = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${creds.id}:${creds.secret}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ grant_type: 'client_credentials' }),
  })
  if (!res.ok) {
    console.error('[spotify] token failed', res.status)
    return null
  }
  const json = (await res.json()) as {
    access_token: string
    expires_in: number
  }
  tokenCache = {
    token: json.access_token,
    expiresAt: Date.now() + json.expires_in * 1000,
  }
  return json.access_token
}

/**
 * Thrown instead of calling Spotify while it's rate limiting us. Callers
 * treat it like an outage: fall back to other sources, and don't cache the
 * missing answer as "not found".
 */
export class SpotifyPausedError extends Error {
  constructor(readonly until: number) {
    super(`Spotify paused until ${new Date(until).toISOString()}`)
  }
}

/** How long to stay away after a 429 that names no Retry-After. */
const DEFAULT_PAUSE_MS = 60_000
/** At most this long, whatever Retry-After says. */
const MAX_PAUSE_MS = 24 * 60 * 60_000
/** How often an instance re-reads the shared pause. */
const PAUSE_RECHECK_MS = 30_000

let pausedUntil = 0
let pauseReadAt = 0

/**
 * When Spotify may be called again (0 when it may now). The pause is shared
 * through service_pauses so one instance's 429 keeps every instance away;
 * each re-reads it at most every 30 seconds. Before migration 018, or with
 * the database unreachable, only this instance's own pause counts.
 */
async function spotifyPausedUntil(): Promise<number> {
  const now = Date.now()
  if (pausedUntil > now) return pausedUntil
  if (now - pauseReadAt > PAUSE_RECHECK_MS) {
    pauseReadAt = now
    try {
      const { data } = await db()
        .from('service_pauses')
        .select('paused_until')
        .eq('service', 'spotify')
        .maybeSingle()
      const until = data ? Date.parse(data.paused_until as string) : 0
      if (until > pausedUntil) pausedUntil = until
    } catch {
      // Keep the local pause only.
    }
  }
  return pausedUntil > now ? pausedUntil : 0
}

/** Retry-After in seconds (Spotify's form) or as an HTTP date. */
export function retryAfterMs(header: string | null, now = Date.now()): number {
  if (!header) return DEFAULT_PAUSE_MS
  const secs = Number(header)
  const ms = Number.isFinite(secs) ? secs * 1000 : Date.parse(header) - now
  if (!Number.isFinite(ms) || ms <= 0) return DEFAULT_PAUSE_MS
  return Math.min(ms, MAX_PAUSE_MS)
}

async function pauseSpotify(ms: number) {
  const until = Date.now() + ms
  if (until <= pausedUntil) return
  pausedUntil = until
  console.warn('[spotify] rate limited; paused for', Math.round(ms / 1000), 's')
  try {
    await db()
      .from('service_pauses')
      .upsert(
        {
          service: 'spotify',
          paused_until: new Date(until).toISOString(),
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'service' },
      )
  } catch {
    // Before migration 018: this instance still stays away.
  }
}

/**
 * GET from the Spotify Web API with the app token. Null when Spotify isn't
 * configured. Throws SpotifyPausedError while rate limited (without making
 * a request), and on the 429 that starts a pause; other statuses are
 * returned for the caller to handle.
 */
export async function spotifyGet(url: string): Promise<Response | null> {
  const until = await spotifyPausedUntil()
  if (until) throw new SpotifyPausedError(until)
  const token = await spotifyAppToken()
  if (!token) return null
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
  })
  if (res.status === 429) {
    await pauseSpotify(retryAfterMs(res.headers.get('retry-after')))
    throw new SpotifyPausedError(pausedUntil)
  }
  return res
}

export type SpotifyArtist = {
  spotify_id: string
  genres: string[]
  image_url: string | null
  popularity: number | null
}

type SearchResponse = {
  artists?: {
    items?: Array<{
      id: string
      name: string
      genres?: string[]
      popularity?: number
      images?: Array<{ url: string; width?: number }>
    }>
  }
}

const normalize = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/[^a-z0-9]/g, '')

/** Returns null when there's no confident match. Throws if Spotify is unavailable. */
export async function findSpotifyArtist(
  name: string,
): Promise<SpotifyArtist | null> {
  const q = encodeURIComponent(`artist:"${name.replace(/"/g, '')}"`)
  const res = await spotifyGet(
    `https://api.spotify.com/v1/search?type=artist&limit=5&q=${q}`,
  )
  if (!res) throw new Error('Spotify unavailable')
  // Throw (rather than return null) so callers don't cache a failure as "no match".
  if (!res.ok) throw new Error(`Spotify search failed (${res.status})`)
  const data = (await res.json()) as SearchResponse
  const items = data.artists?.items ?? []
  // Only accept an exact (normalised) name match: a wrong artist's genres are
  // worse than none.
  const match = items.find((a) => normalize(a.name) === normalize(name))
  if (!match) return null
  const image = [...(match.images ?? [])]
    .sort((a, b) => (a.width ?? 0) - (b.width ?? 0))
    .find((i) => (i.width ?? 0) >= 160)
  return {
    spotify_id: match.id,
    genres: match.genres ?? [],
    image_url: image?.url ?? match.images?.[0]?.url ?? null,
    popularity: typeof match.popularity === 'number' ? match.popularity : null,
  }
}
