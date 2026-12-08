import {
  artistDisplay,
  cleanArtistName,
  discogsGet,
} from '#/lib/discogs.server'
import type {
  DiscogsCollectionPage,
  DiscogsCollectionValue,
  DiscogsMaster,
  DiscogsRelease,
  DiscogsWantsPage,
  OAuthToken,
} from '#/lib/discogs.server'
import {
  albumDurationSec,
  findArtwork,
  findMissingTrackLengths,
  LOOKUP_RETRY_DAYS,
  matchKey,
  storedTrackLengths,
} from '#/lib/artwork.server'
import type {
  Artwork,
  ArtworkResult,
  StoredTrack,
  TrackLengths,
} from '#/lib/artwork.server'
import { findBonusTracks } from '#/lib/bonus-tracks.server'
import { editionTokens } from '#/lib/editions'
import { env } from '#/lib/env.server'
import { findSpotifyArtist, SpotifyPausedError } from '#/lib/spotify.server'
import type { SpotifyArtist } from '#/lib/spotify.server'
import {
  ARTWORK_VERSION,
  DETAILS_VERSION,
  detailsOutdated,
} from '#/lib/records'
import { db, selectAll } from '#/lib/supabase.server'
import type { UserRow } from '#/lib/supabase.server'
import { parseVinylLook } from '#/lib/vinyl-color'
import type { DiscogsFormat } from '#/lib/vinyl-color'

const auth = (u: UserRow): OAuthToken => ({
  token: u.oauth_token,
  secret: u.oauth_token_secret,
})

export type SyncResult = { total: number; added: number; removed: number }

/** How often a sync walks the whole collection even when nothing looks new. */
const FULL_WALK_EVERY_MS = 7 * 86_400_000

export type WalkStep = 'continue' | 'stop-early' | 'full-walk' | 'removals'

/**
 * What the collection walk does after a page, newest first. Kept pure so the
 * rules can be checked by hand.
 *
 * - `full-walk`: the last full walk is over a week old (or never happened),
 *   so walk every page anyway; ratings and folders change on old records too.
 * - `continue`: this page had records we haven't seen; keep going.
 * - `stop-early`: a whole page of records we already have, and our count plus
 *   the new ones equals Discogs' total, so nothing was removed either.
 * - `removals`: a whole page of known records but the counts don't add up, so
 *   something was sold or removed; only a full walk can tell which.
 */
export function walkStep(s: {
  /** When the user's last full walk started, or null if never. */
  lastFullWalkAt: string | null
  now: number
  /** Every instance_id on this page was already in the database. */
  pageAllKnown: boolean
  /** Instances in the database before this sync. */
  known: number
  /** Instances seen so far in this sync that weren't in the database. */
  added: number
  /** Discogs' `pagination.items`. */
  discogsItems: number
}): WalkStep {
  if (
    !s.lastFullWalkAt ||
    s.now - Date.parse(s.lastFullWalkAt) > FULL_WALK_EVERY_MS
  )
    return 'full-walk'
  if (!s.pageAllKnown) return 'continue'
  return s.known + s.added === s.discogsItems ? 'stop-early' : 'removals'
}

/**
 * Mirrors the user's Discogs collection (all folders) into the database.
 * Cheap: pages are read newest first and the walk stops at the first page of
 * records we already have, unless something was removed or the last full
 * walk is a week old. Plus one request for the collection value.
 */
export async function syncCollection(
  user: UserRow,
  trigger: 'manual' | 'cron' | 'signup' | 'visit' = 'manual',
): Promise<SyncResult> {
  const supabase = db()
  const { data: run } = await supabase
    .from('sync_runs')
    .insert({ user_id: user.id, trigger })
    .select('id')
    .single()

  try {
    const { data: existing, error: exErr } = await selectAll((from, to) =>
      supabase
        .from('collection_items')
        .select('instance_id')
        .eq('user_id', user.id)
        .order('instance_id')
        .range(from, to),
    )
    if (exErr) throw exErr
    const before = new Set((existing ?? []).map((r) => Number(r.instance_id)))

    // Before migration 016 there's no full_walk column; the query errors, the
    // date stays null and every sync walks everything, as it always did.
    const { data: lastFull } = await supabase
      .from('sync_runs')
      .select('started_at')
      .eq('user_id', user.id)
      .eq('status', 'ok')
      .eq('full_walk', true)
      .order('started_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    const lastFullWalkAt = (lastFull?.started_at as string | undefined) ?? null

    const seen = new Set<number>()
    let newSeen = 0
    let discogsItems = 0
    // Once a full walk is decided on, every page is read.
    let fullWalk = false
    let stoppedEarly = false
    const username = encodeURIComponent(user.discogs_username)
    for (let page = 1, pages = 1; page <= pages; page++) {
      const data = await discogsGet<DiscogsCollectionPage>(
        `/users/${username}/collection/folders/0/releases?per_page=100&page=${page}&sort=added&sort_order=desc`,
        auth(user),
      )
      pages = data.pagination.pages
      discogsItems = data.pagination.items

      // A release can appear twice (two copies), so de-dupe before upserting.
      const releases = new Map<number, Record<string, unknown>>()
      for (const item of data.releases) {
        const b = item.basic_information
        releases.set(b.id, {
          id: b.id,
          master_id: b.master_id || null,
          title: b.title,
          artist_display: artistDisplay(b.artists),
          artists: b.artists,
          year: b.year || null,
          genres: b.genres ?? [],
          styles: b.styles ?? [],
          labels: (b.labels ?? []).map((l) => ({
            id: l.id,
            name: cleanArtistName(l.name),
            catno: l.catno,
          })),
          formats: b.formats ?? [],
          vinyl_look: parseVinylLook(b.formats),
          cover_image: b.cover_image || null,
          thumb: b.thumb || null,
          updated_at: new Date().toISOString(),
        })
      }
      if (releases.size) {
        // Only basic columns are sent, so enrichment columns survive the upsert.
        const { error } = await supabase
          .from('releases')
          .upsert([...releases.values()], { onConflict: 'id' })
        if (error) throw error
      }

      const items = data.releases.map((item) => {
        if (!seen.has(item.instance_id) && !before.has(item.instance_id))
          newSeen++
        seen.add(item.instance_id)
        return {
          instance_id: item.instance_id,
          user_id: user.id,
          release_id: item.basic_information.id,
          folder_id: item.folder_id,
          rating: item.rating || null,
          date_added: item.date_added,
        }
      })
      if (items.length) {
        const { error } = await supabase
          .from('collection_items')
          .upsert(items, { onConflict: 'instance_id' })
        if (error) throw error
      }

      if (!fullWalk) {
        const step = walkStep({
          lastFullWalkAt,
          now: Date.now(),
          pageAllKnown: data.releases.every((i) => before.has(i.instance_id)),
          known: before.size,
          added: newSeen,
          discogsItems,
        })
        if (step === 'stop-early') {
          stoppedEarly = true
          break
        }
        if (step !== 'continue') fullWalk = true
      }
    }

    // Records sold or removed on Discogs disappear here too. Only a walk that
    // reached the last page has seen everything; an early stop means the
    // counts matched, so there is nothing to remove.
    const removedIds = stoppedEarly
      ? []
      : [...before].filter((id) => !seen.has(id))
    if (removedIds.length) {
      const { error } = await supabase
        .from('collection_items')
        .delete()
        .eq('user_id', user.id)
        .in('instance_id', removedIds)
      if (error) throw error
    }
    const added = [...seen].filter((id) => !before.has(id)).length

    // Collection value is only visible to the owner's own token; skip quietly
    // if Discogs refuses (e.g. an empty collection).
    let collectionValue = user.collection_value
    try {
      const v = await discogsGet<DiscogsCollectionValue>(
        `/users/${username}/collection/value`,
        auth(user),
      )
      collectionValue = { ...v, fetched_at: new Date().toISOString() }
    } catch (e) {
      console.warn('[sync] collection value unavailable', (e as Error).message)
    }

    // The wantlist powers "friends who have your wants". Not worth failing the
    // sync over (and the table only exists after migration 006).
    try {
      await syncWantlist(user)
    } catch (e) {
      console.warn('[sync] wantlist unavailable', (e as Error).message)
    }

    await supabase
      .from('users')
      .update({
        last_synced_at: new Date().toISOString(),
        collection_value: collectionValue,
      })
      .eq('id', user.id)

    // After an early stop `seen` holds only the newest pages; the counts
    // matched, so the collection is what we had plus what's new.
    const total = stoppedEarly ? before.size + added : seen.size
    const result = { total, added, removed: removedIds.length }
    if (run) {
      await supabase
        .from('sync_runs')
        .update({
          status: 'ok',
          items_total: result.total,
          items_added: result.added,
          items_removed: result.removed,
          finished_at: new Date().toISOString(),
        })
        .eq('id', run.id)
      // On its own so a database without migration 016 still records the run.
      if (!stoppedEarly)
        await supabase
          .from('sync_runs')
          .update({ full_walk: true })
          .eq('id', run.id)
    }
    return result
  } catch (e) {
    if (run) {
      await supabase
        .from('sync_runs')
        .update({
          status: 'error',
          error: String((e as Error).message ?? e),
          finished_at: new Date().toISOString(),
        })
        .eq('id', run.id)
    }
    throw e
  }
}

/** Mirrors the Discogs wantlist: one request per 100 wants. */
async function syncWantlist(user: UserRow) {
  const supabase = db()
  const username = encodeURIComponent(user.discogs_username)
  const rows = new Map<number, Record<string, unknown>>()
  for (let page = 1, pages = 1; page <= pages; page++) {
    const data = await discogsGet<DiscogsWantsPage>(
      `/users/${username}/wants?per_page=100&page=${page}`,
      auth(user),
    )
    pages = data.pagination.pages
    for (const w of data.wants) {
      const b = w.basic_information
      rows.set(b.id, {
        user_id: user.id,
        release_id: b.id,
        master_id: b.master_id || null,
        title: b.title,
        artist_display: artistDisplay(b.artists),
        year: b.year || null,
        thumb: b.thumb || null,
        cover_image: b.cover_image || null,
        vinyl_look: parseVinylLook(b.formats),
        artists: b.artists,
        formats: b.formats ?? [],
        date_added: w.date_added,
      })
    }
  }
  if (rows.size) {
    const { error } = await supabase
      .from('want_items')
      .upsert([...rows.values()], { onConflict: 'user_id,release_id' })
    if (error) throw error
  }
  const { data: existing, error } = await selectAll((from, to) =>
    supabase
      .from('want_items')
      .select('release_id')
      .eq('user_id', user.id)
      .order('release_id')
      .range(from, to),
  )
  if (error) throw error
  const gone = (existing ?? [])
    .map((r) => Number(r.release_id))
    .filter((id) => !rows.has(id))
  if (gone.length) {
    const { error: delErr } = await supabase
      .from('want_items')
      .delete()
      .eq('user_id', user.id)
      .in('release_id', gone)
    if (delErr) throw delErr
  }
}

/** 243 → "4:03", as Discogs writes track times. */
function formatTrackTime(sec: number): string {
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const ss = String(sec % 60).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`
}

function parseDuration(d: string | undefined): number {
  if (!d) return 0
  const parts = d.split(':').map(Number)
  if (parts.some(Number.isNaN)) return 0
  return parts.reduce((acc, n) => acc * 60 + n, 0)
}

const REENRICH_AFTER_DAYS = 30
/**
 * A record whose cover lookup didn't finish (Spotify rate limited, say) is
 * enriched again once its last try is this old: the next daily sync, not
 * the next call of the same sync, which would spin on it.
 */
const UNFINISHED_ARTWORK_RETRY_HOURS = 12

export type EnrichResult = { processed: number; remaining: number }

type EnrichRow = {
  id: number
  master_id: number | null
  title: string
  year: number | null
  artists: Array<{ id: number; name: string }>
  formats: DiscogsFormat[]
  enriched_at: string | null
  details_version: number
  tracklist: StoredTrack[] | null
  is_special_edition: boolean | null
  artwork_url: string | null
  artwork_checked_at: string | null
  album_artwork_url: string | null
  duration_sec: number | null
  duration_source: string | null
  /** Absent before migration 018. */
  lengths_checked_at?: string | null
}

/** Which service a stored cover URL is from. */
export function artworkSourceOf(url: string): Artwork['source'] | null {
  const host = /^https:\/\/([^/]+)/.exec(url)?.[1] ?? ''
  if (host === 'coverartarchive.org') return 'caa'
  if (host.endsWith('mzstatic.com')) return 'itunes'
  if (host.endsWith('scdn.co')) return 'spotify'
  return null
}

/**
 * Whether a release's cover should be looked up (again): never looked up
 * (or the last lookup didn't finish), or nothing found and either the last
 * try is over LOOKUP_RETRY_DAYS old or it predates the last change to how
 * covers are found. A cover once found is kept for good, whatever changes
 * later. Pure, for checking by hand.
 */
export function artworkDue(
  rel: Pick<
    EnrichRow,
    | 'artwork_checked_at'
    | 'details_version'
    | 'artwork_url'
    | 'album_artwork_url'
  >,
  isEdition: boolean,
  retryBefore: string,
): boolean {
  if (!rel.artwork_checked_at) return true
  // An edition wants its own edition's cover; the rest, the album's.
  const have = isEdition ? rel.artwork_url : rel.album_artwork_url
  if (have) return false
  return (
    rel.details_version < ARTWORK_VERSION ||
    rel.artwork_checked_at < retryBefore
  )
}

/**
 * The regular album's cover from another pressing of the same album (same
 * Discogs master, same title), so a popular album is looked up once rather
 * than once per pressing. Its id is unknown (''), so it can't be used for
 * a tracklist.
 */
async function siblingAlbumCover(
  masterId: number | null,
  releaseId: number,
  title: string,
): Promise<Artwork | null> {
  if (!masterId) return null
  const { data } = await db()
    .from('releases')
    .select('title, album_artwork_url, album_artwork_thumb')
    .eq('master_id', masterId)
    .neq('id', releaseId)
    .not('album_artwork_url', 'is', null)
    .not('artwork_checked_at', 'is', null)
    .gte('details_version', ARTWORK_VERSION)
    .limit(20)
  const key = matchKey(title)
  const hit = (data ?? []).find((r) => matchKey(r.title as string) === key)
  const url = hit?.album_artwork_url as string | undefined
  const source = url ? artworkSourceOf(url) : null
  if (!hit || !url || !source) return null
  return {
    url,
    thumb: (hit.album_artwork_thumb as string | null) ?? url,
    source,
    id: '',
    name: title,
  }
}

/**
 * Covers for a release: the album's from another pressing when there is
 * one, and a search only for what that leaves (an edition's own cover, or
 * everything when no pressing has been looked up yet).
 */
async function lookUpArtwork(r: {
  artist: string
  title: string
  editionText: string
  isEdition: boolean
  masterId: number | null
  releaseId: number
}): Promise<ArtworkResult> {
  if (!r.artist) return { album: null, edition: null, complete: true }
  const known = await siblingAlbumCover(r.masterId, r.releaseId, r.title)
  if (known && !r.isEdition)
    return { album: known, edition: null, complete: true }
  return findArtwork(
    r.artist,
    r.title,
    r.editionText,
    { masterId: r.masterId, releaseId: r.releaseId },
    known,
  )
}

/** An LP or album, not a single or EP (whose B-sides aren't extras). */
function isAlbum(formats: DiscogsFormat[]): boolean {
  const d = formats.flatMap((f) => f.descriptions ?? [])
  return (
    d.some((x) => x === 'LP' || x === 'Album') &&
    !d.some((x) => /^(Single|Maxi-Single|EP|Mini-Album)$/.test(x))
  )
}

/**
 * Fetches full release details (community have/want, marketplace price in
 * USD, tracklist, original release year from the master) plus clean album
 * artwork and Spotify artist info, for releases that are missing them or
 * stale. Stops after `budgetMs` so it fits comfortably in one serverless call;
 * the client (or cron) calls again until `remaining` is 0.
 */
export async function enrichBatch(
  user: UserRow,
  budgetMs = 40_000,
): Promise<EnrichResult> {
  const started = Date.now()
  const supabase = db()
  const staleBefore = new Date(
    Date.now() - REENRICH_AFTER_DAYS * 86_400_000,
  ).toISOString()
  const retryBefore = new Date(
    Date.now() - LOOKUP_RETRY_DAYS * 86_400_000,
  ).toISOString()
  const unfinishedBefore = new Date(
    Date.now() - UNFINISHED_ARTWORK_RETRY_HOURS * 3_600_000,
  ).toISOString()

  const { data: rows, error } = await selectAll((from, to) =>
    supabase
      .from('collection_items')
      // Every column, so this works before and after migration 018 adds
      // lengths_checked_at (and the update only writes it once it exists).
      .select('release:releases!inner(*)')
      .eq('user_id', user.id)
      .order('instance_id')
      .range(from, to),
  )
  if (error) throw error

  const todo = new Map<number, EnrichRow>()
  // Releases due because enrichment improved, not just because they're a
  // month old: these look their track lengths up again.
  const outdated = new Set<number>()
  for (const r of rows ?? []) {
    const rel = r.release as unknown as EnrichRow
    const isOutdated = detailsOutdated(
      rel.details_version,
      rel.tracklist,
      rel.is_special_edition,
      rel.album_artwork_url,
    )
    if (isOutdated) outdated.add(rel.id)
    if (
      !rel.enriched_at ||
      rel.enriched_at < staleBefore ||
      isOutdated ||
      (!rel.artwork_checked_at && rel.enriched_at < unfinishedBefore)
    )
      todo.set(rel.id, rel)
  }

  // Master id → its year (null when Discogs had none), for this batch, so two
  // pressings of one album never fetch the same master.
  const masterYears = new Map<number, number | null>()
  // Masters fetched in this batch (null when the request failed).
  const masters = new Map<number, Promise<DiscogsMaster | null>>()
  const getMaster = (id: number) => {
    let m = masters.get(id)
    if (!m) {
      m = discogsGet<DiscogsMaster>(`/masters/${id}`, auth(user)).catch(
        () => null,
      )
      masters.set(id, m)
    }
    return m
  }

  let processed = 0
  for (const rel of todo.values()) {
    if (Date.now() - started > budgetMs) break

    const full = await discogsGet<DiscogsRelease>(
      `/releases/${rel.id}?curr_abbr=USD`,
      auth(user),
    )
    // The master is only fetched for its year, which every pressing shares:
    // when another pressing already has it, that costs a database read, not a
    // Discogs request. The earliest is taken, since a pressing whose master
    // couldn't be read fell back to its own, later year.
    let masterYear: number | null = null
    if (rel.master_id) {
      if (masterYears.has(rel.master_id)) {
        masterYear = masterYears.get(rel.master_id) ?? null
      } else {
        const { data: sibling } = await supabase
          .from('releases')
          .select('original_year')
          .eq('master_id', rel.master_id)
          .not('original_year', 'is', null)
          .order('original_year', { ascending: true })
          .limit(1)
          .maybeSingle()
        masterYear =
          (sibling?.original_year as number | undefined) ??
          (await getMaster(rel.master_id))?.year ??
          null
        masterYears.set(rel.master_id, masterYear)
      }
    }
    const tracks = (full.tracklist ?? []).filter((t) => t.type_ === 'track')
    // Only trust Discogs' runtime when every track has a time; a partial sum
    // would undercount.
    const discogsDuration = tracks.every((t) => parseDuration(t.duration) > 0)
      ? tracks.reduce((s, t) => s + parseDuration(t.duration), 0)
      : 0
    let duration: { sec: number; source: string } | null = discogsDuration
      ? { sec: discogsDuration, source: 'discogs' }
      : null
    // Lengths for the tracks Discogs has no time for, by position.
    let streamed: TrackLengths | null = null

    // Search under the artist's real name, not a Discogs alias ("Jfff Mills").
    const searchArtist = cleanArtistName(rel.artists[0]?.name ?? '')
    // Format text and descriptions can name the edition ("10th Anniversary").
    const editionText = (rel.formats ?? [])
      .map((f) => [f.text, ...(f.descriptions ?? [])].join(' '))
      .join(' ')
    const isEdition = editionTokens(`${rel.title} ${editionText}`).length > 0

    // Tracks beyond the original album, on albums only: a single's B-sides
    // are the single. The master's tracklist settles it, so it's fetched
    // (once per album) for editions and for records whose headings or
    // titles suggest extras; the rest never cost a request.
    let bonus = isAlbum(rel.formats ?? [])
      ? findBonusTracks(full.tracklist ?? [], { isEdition })
      : new Set<number>()
    if (
      rel.master_id &&
      isAlbum(rel.formats ?? []) &&
      (isEdition || bonus.size)
    ) {
      const master = await getMaster(rel.master_id)
      if (master?.tracklist)
        bonus = findBonusTracks(full.tracklist ?? [], {
          isEdition,
          master: master.tracklist,
        })
    }
    // Covers: looked up when due, and kept through the monthly refresh.
    let artwork: Record<string, unknown> = {}
    let found: ArtworkResult | null = null
    if (artworkDue(rel, isEdition, retryBefore))
      try {
        found = await lookUpArtwork({
          artist: searchArtist,
          title: rel.title,
          editionText,
          isEdition,
          masterId: rel.master_id,
          releaseId: rel.id,
        })
        // A special edition only takes a streaming cover of the same edition;
        // otherwise the release's own Discogs image is used (artwork_url null).
        const chosen = isEdition ? found.edition : found.album
        artwork = found.complete
          ? {
              artwork_url: chosen?.url ?? null,
              artwork_thumb: chosen?.thumb ?? null,
              artwork_source: chosen?.source ?? null,
              album_artwork_url: found.album?.url ?? null,
              album_artwork_thumb: found.album?.thumb ?? null,
              artwork_checked_at: new Date().toISOString(),
            }
          : {
              // Spotify or another needed source failed (rate limited): show
              // what was found, and leave it unchecked so it's looked up
              // again next time.
              ...(chosen
                ? {
                    artwork_url: chosen.url,
                    artwork_thumb: chosen.thumb,
                    artwork_source: chosen.source,
                  }
                : {}),
              artwork_checked_at: null,
              ...(found.album
                ? {
                    album_artwork_url: found.album.url,
                    album_artwork_thumb: found.album.thumb,
                  }
                : {}),
            }
      } catch {
        // Sources down: leave the cover as it is and try again next run.
      }

    // Tracks without a Discogs time take their streaming length, matched by
    // song title, so every track on the card has one. Looked up when due,
    // like covers; otherwise the lengths found last time are kept.
    let lengthsChecked = false
    const lengthsDue =
      !rel.lengths_checked_at ||
      rel.lengths_checked_at < retryBefore ||
      outdated.has(rel.id)
    if (!duration && searchArtist && !lengthsDue) {
      streamed = storedTrackLengths(rel.tracklist, tracks)
      const secs = tracks.map(
        (t) =>
          parseDuration(t.duration) ||
          streamed?.lengths.find((l) => l.position === t.position)?.sec ||
          0,
      )
      if (streamed && secs.every((n) => n > 0))
        duration = {
          sec: secs.reduce((a, b) => a + b, 0),
          source: streamed.source,
        }
      else if (
        rel.duration_sec &&
        (rel.duration_source === 'spotify' || rel.duration_source === 'itunes')
      )
        duration = { sec: rel.duration_sec, source: rel.duration_source }
    } else if (!duration && searchArtist) {
      let complete = true
      try {
        // The streaming album, for its tracklist: a Cover Art Archive cover
        // or one taken from another pressing has none, and a cover kept from
        // last time wasn't looked up, so search the streaming services.
        let tracksAlbum: Artwork | null =
          found?.album?.id && found.album.source !== 'caa' ? found.album : null
        if (!tracksAlbum) {
          const r = await findArtwork(searchArtist, rel.title)
          tracksAlbum = r.album
          complete &&= r.complete
        }
        const lookup = await findMissingTrackLengths(
          searchArtist,
          tracksAlbum,
          tracks.map((t) => ({
            ...t,
            artist: t.artists?.[0]
              ? cleanArtistName(t.artists[0].name)
              : undefined,
          })),
        )
        streamed = lookup.found
        complete &&= lookup.complete
        const byPosition = new Map(
          streamed?.lengths.map((l) => [l.position, l.sec]),
        )
        const secs = tracks.map(
          (t) => parseDuration(t.duration) || byPosition.get(t.position) || 0,
        )
        if (streamed && secs.every((n) => n > 0))
          duration = {
            sec: secs.reduce((a, b) => a + b, 0),
            source: streamed.source,
          }
        // Some tracks still unknown: the digital album's length, counting
        // only as many tracks as the vinyl has.
        if (!duration && tracksAlbum) {
          const sec = await albumDurationSec(
            tracksAlbum,
            tracks.length || undefined,
          )
          if (sec) duration = { sec, source: tracksAlbum.source }
        }
      } catch {
        // Sources down or Spotify rate limited: look again next run.
        complete = false
      }
      lengthsChecked = complete
    }

    const { error: upErr } = await supabase
      .from('releases')
      .update({
        country: full.country ?? null,
        released: full.released ?? null,
        community_have: full.community?.have ?? null,
        community_want: full.community?.want ?? null,
        community_rating: full.community?.rating?.average ?? null,
        lowest_price: full.lowest_price ?? null,
        price_currency: 'USD',
        num_for_sale: full.num_for_sale ?? null,
        tracklist: tracks.map((t, i) => {
          const streamedLength =
            !parseDuration(t.duration) &&
            streamed?.lengths.find((l) => l.position === t.position)
          return {
            position: t.position,
            title: t.title,
            ...(streamedLength
              ? {
                  duration: formatTrackTime(streamedLength.sec),
                  source: streamedLength.source,
                }
              : { duration: t.duration }),
            ...(bonus.has(i) ? { bonus: true } : {}),
          }
        }),
        duration_sec: duration?.sec ?? null,
        duration_source: duration?.source ?? null,
        // A master's year is the first release; fall back to this pressing.
        original_year: masterYear || rel.year || null,
        is_special_edition: isEdition,
        ...artwork,
        // Only once migration 018 has added the column.
        ...(lengthsChecked && 'lengths_checked_at' in rel
          ? { lengths_checked_at: new Date().toISOString() }
          : {}),
        details_version: DETAILS_VERSION,
        enriched_at: new Date().toISOString(),
      })
      .eq('id', rel.id)
    if (upErr) throw upErr

    await enrichArtists(rel.artists)
    processed++
  }

  // Wants get clean artwork too, with whatever time the records left.
  const wants = await enrichWantArtwork(user, started + budgetMs)
  return {
    processed: processed + wants.processed,
    remaining: Math.max(0, todo.size - processed) + wants.remaining,
  }
}

type SharedArtwork = {
  artwork_url: string | null
  artwork_thumb: string | null
  artwork_checked_at: string
}

/**
 * A finished artwork lookup for this release made for someone else: its
 * record in a collection, or another user's want. A miss counts only while
 * it's recent; an older one is worth searching again.
 */
async function sharedWantArtwork(
  releaseId: number,
  userId: string,
  retryBefore: string,
): Promise<SharedArtwork | null> {
  const usable = (r: SharedArtwork | null | undefined) =>
    r && (r.artwork_url || r.artwork_checked_at >= retryBefore) ? r : null
  const { data: rel } = await db()
    .from('releases')
    .select('artwork_url, artwork_thumb, artwork_checked_at')
    .eq('id', releaseId)
    .not('artwork_checked_at', 'is', null)
    .gte('details_version', ARTWORK_VERSION)
    .maybeSingle()
  const fromRelease = usable(rel)
  if (fromRelease) return fromRelease
  const { data: wants } = await db()
    .from('want_items')
    .select('artwork_url, artwork_thumb, artwork_checked_at')
    .eq('release_id', releaseId)
    .neq('user_id', userId)
    .not('artwork_checked_at', 'is', null)
    .order('artwork_checked_at', { ascending: false })
    .limit(1)
  return usable(wants?.[0])
}

/**
 * Clean album artwork for the wantlist, found the way collection records get
 * theirs. Looked up once per want (again after LOOKUP_RETRY_DAYS if nothing
 * was found), until `deadline`. A lookup already made for the same release,
 * in someone's collection or wantlist, is reused rather than repeated.
 * Quietly does nothing before migration 013.
 */
async function enrichWantArtwork(
  user: UserRow,
  deadline: number,
): Promise<EnrichResult> {
  const supabase = db()
  const retryBefore = new Date(
    Date.now() - LOOKUP_RETRY_DAYS * 86_400_000,
  ).toISOString()
  const { data: rows, error } = await supabase
    .from('want_items')
    .select(
      'release_id, master_id, title, artists, formats, artwork_url, artwork_checked_at',
    )
    .eq('user_id', user.id)
    // Filled by the sync after migration 013; older rows wait for it.
    .not('artists', 'is', null)
  if (error) return { processed: 0, remaining: 0 }

  type WantRow = {
    release_id: number
    master_id: number | null
    title: string
    artists: Array<{ id: number; name: string }>
    formats: DiscogsFormat[] | null
    artwork_url: string | null
    artwork_checked_at: string | null
  }
  const todo = (rows as WantRow[]).filter(
    (w) =>
      !w.artwork_checked_at ||
      (!w.artwork_url && w.artwork_checked_at < retryBefore),
  )

  const save = async (releaseId: number, fields: SharedArtwork) => {
    const { error: upErr } = await supabase
      .from('want_items')
      .update(fields)
      .eq('user_id', user.id)
      .eq('release_id', releaseId)
    if (upErr) throw upErr
  }

  let processed = 0
  for (const w of todo) {
    if (Date.now() > deadline) break
    processed++
    const shared = await sharedWantArtwork(w.release_id, user.id, retryBefore)
    if (shared) {
      await save(w.release_id, shared)
      continue
    }

    const searchArtist = cleanArtistName(w.artists[0]?.name ?? '')
    const editionText = (w.formats ?? [])
      .map((f) => [f.text, ...(f.descriptions ?? [])].join(' '))
      .join(' ')
    const isEdition = editionTokens(`${w.title} ${editionText}`).length > 0
    let found: ArtworkResult
    try {
      found = await lookUpArtwork({
        artist: searchArtist,
        title: w.title,
        editionText,
        isEdition,
        masterId: w.master_id,
        releaseId: w.release_id,
      })
    } catch {
      // Sources down: stop here and try again on the next run.
      processed--
      break
    }
    // Same rule as records: an edition only takes its own edition's cover,
    // otherwise it keeps the Discogs image.
    const chosen = isEdition ? found.edition : found.album
    if (!found.complete) {
      // Spotify or another needed source couldn't answer (rate limited,
      // say): not a real miss, and not final either. Show what was found,
      // leave it unchecked, and stop: the rest wait for the next run.
      if (chosen) {
        const { error: upErr } = await supabase
          .from('want_items')
          .update({ artwork_url: chosen.url, artwork_thumb: chosen.thumb })
          .eq('user_id', user.id)
          .eq('release_id', w.release_id)
        if (upErr) throw upErr
      }
      processed--
      break
    }
    await save(w.release_id, {
      artwork_url: chosen?.url ?? null,
      artwork_thumb: chosen?.thumb ?? null,
      artwork_checked_at: new Date().toISOString(),
    })
  }
  return { processed, remaining: todo.length - processed }
}

async function enrichArtists(artists: Array<{ id: number; name: string }>) {
  if (!env.spotify) return
  const supabase = db()
  // "Various" (id 194) and friends aren't real artists.
  const real = artists.filter((a) => a.id && a.id !== 194)
  if (!real.length) return
  const { data: known } = await supabase
    .from('artists')
    .select('discogs_id')
    .in(
      'discogs_id',
      real.map((a) => a.id),
    )
  const knownIds = new Set((known ?? []).map((k) => Number(k.discogs_id)))

  for (const a of real) {
    if (knownIds.has(a.id)) continue
    const name = cleanArtistName(a.name)
    let found: SpotifyArtist | null
    try {
      found = await findSpotifyArtist(name)
    } catch (e) {
      // Rate limited: the rest wait for the next run.
      if (e instanceof SpotifyPausedError) return
      console.warn('[spotify] skipped', name, (e as Error).message)
      continue
    }
    // Cache misses too, so we don't search for the same artist every sync.
    await supabase.from('artists').upsert(
      {
        discogs_id: a.id,
        name,
        spotify_id: found?.spotify_id ?? null,
        spotify_genres: found?.genres ?? [],
        image_url: found?.image_url ?? null,
        popularity: found?.popularity ?? null,
        looked_up_at: new Date().toISOString(),
      },
      { onConflict: 'discogs_id' },
    )
  }
}
