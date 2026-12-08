import { editionTokens } from '#/lib/editions'
import { recordFactsFor } from '#/lib/record-facts.server'
import { SpotifyPausedError, spotifyGet } from '#/lib/spotify.server'
import { trackSeconds } from '#/lib/track-follower'

// Clean album artwork. A Discogs release's primary image is often a photo of
// the sleeve and disc, so we take the album's front cover from the Cover Art
// Archive first (no key, no quota), then look the album up on Spotify, whose
// Development Mode quota is the tightest, then on Apple (iTunes Search, no
// key needed), and only fall back to Discogs if none has a confident match.
// When Spotify was needed but couldn't answer (rate limited), Apple's cover
// is shown but the lookup isn't finished: Spotify is asked again on the next
// sync.
//
// Special editions ("10th Anniversary", "Deluxe") often have their own
// artwork, so for those we look for a streaming match of the same edition;
// without one, the release's own Discogs image is the better choice.

export type Artwork = {
  url: string
  thumb: string
  source: 'caa' | 'spotify' | 'itunes'
  /**
   * Spotify album id or Apple collection id, for looking up track lengths;
   * for the Cover Art Archive, the MusicBrainz release group (no tracks).
   */
  id: string
  /** The streaming service's album name, e.g. "Peripheral Vision (10 Year Anniversary…)". */
  name: string
}

export type ArtworkResult = {
  /** The regular album's cover. */
  album: Artwork | null
  /** A cover for this specific edition, when the release is one and a match exists. */
  edition: Artwork | null
  /**
   * False when Spotify couldn't answer (rate limited, say), or when another
   * source that was still needed failed (MusicBrainz or the Cover Art
   * Archive not answering): the cover then means "not final yet", and
   * shouldn't be cached as checked, so Spotify is asked again next time.
   */
  complete: boolean
}

/** Loose-but-safe comparison key: case, accents, punctuation and edition noise removed. */
export function matchKey(s: string): string {
  return (
    s
      .toLowerCase()
      .normalize('NFKD')
      .replace(/\p{M}/gu, '')
      .replace(/&|\+/g, ' and ')
      .replace(/\s*[([].*?[)\]]\s*/g, ' ') // "(2022 Remaster)", "[Deluxe]"
      .replace(
        /\s+-\s+(ep|single|remaster(ed)?|deluxe.*|\d+(th)? (year )?anniversary.*)$/g,
        '',
      )
      .replace(/\b(the|a|an)\b/g, '')
      // Streaming services often append the format with no dash: "Opium EP".
      .replace(/(\S)\s+(ep|single)$/g, '$1')
      .replace(/[^a-z0-9]/g, '')
  )
}

function sameArtist(want: string, got: string) {
  const [w, g] = [matchKey(want), matchKey(got)]
  return (
    w === g ||
    (w.length > 3 && g.length > 3 && (w.includes(g) || g.includes(w)))
  )
}

/** Search-friendly title: drop "(10th Anniversary Edition)" and friends. */
const searchTitle = (t: string) => t.replace(/\s*[([].*?[)\]]\s*/g, ' ').trim()

async function spotifySearch(
  query: string,
): Promise<Array<Artwork & { artists: string[] }>> {
  const res = await spotifyGet(
    `https://api.spotify.com/v1/search?type=album&limit=10&q=${encodeURIComponent(query)}`,
  )
  if (!res) return []
  if (!res.ok) throw new Error(`Spotify album search failed (${res.status})`)
  const data = (await res.json()) as {
    albums?: {
      items?: Array<{
        id: string
        name: string
        artists: Array<{ name: string }>
        images?: Array<{ url: string; width?: number }>
      }>
    }
  }
  return (data.albums?.items ?? []).flatMap((a) => {
    if (!a.images?.length) return []
    const bySize = [...a.images].sort((x, y) => (y.width ?? 0) - (x.width ?? 0))
    const mid = bySize.find(
      (i) => (i.width ?? 0) <= 300 && (i.width ?? 0) >= 200,
    )
    return [
      {
        artists: a.artists.map((x) => x.name),
        id: a.id,
        name: a.name,
        url: bySize[0].url,
        thumb: (mid ?? bySize[0]).url,
        source: 'spotify' as const,
      },
    ]
  })
}

async function itunesSearch(
  query: string,
): Promise<Array<Artwork & { artists: string[] }>> {
  const res = await fetch(
    `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&entity=album&limit=25`,
  )
  if (!res.ok) throw new Error(`iTunes search failed (${res.status})`)
  const data = (await res.json()) as {
    results?: Array<{
      collectionId: number
      artistName: string
      collectionName: string
      artworkUrl100?: string
    }>
  }
  return (data.results ?? []).flatMap((r) =>
    r.artworkUrl100
      ? [
          {
            artists: [r.artistName],
            id: String(r.collectionId),
            name: r.collectionName,
            // Apple serves any size by rewriting the dimensions in the URL.
            url: r.artworkUrl100.replace(/\/\d+x\d+bb\./, '/1000x1000bb.'),
            thumb: r.artworkUrl100.replace(/\/\d+x\d+bb\./, '/300x300bb.'),
            source: 'itunes' as const,
          },
        ]
      : [],
  )
}

/** The Discogs ids that lead to a MusicBrainz release group. */
export type ArtworkIds = { masterId?: number | null; releaseId: number }

const CAA_TIMEOUT_MS = 8_000

/**
 * Narrowest short-to-long side ratio taken as a sleeve. An uneven LP scan
 * is 0.96 or squarer; a CD booklet or a photo of a jewel case is about 0.88
 * (142 × 125 mm), with the artwork cropped or behind plastic.
 */
const MIN_SQUARENESS = 0.93

/** Width and height from a JPEG's start-of-frame marker; null if not found. */
export function jpegSize(
  bytes: Uint8Array,
): { width: number; height: number } | null {
  let i = 2 // past the SOI marker
  while (i + 9 < bytes.length) {
    if (bytes[i] !== 0xff) return null
    const marker = bytes[i + 1]
    if (marker === 0xff) {
      i++ // fill byte
      continue
    }
    // SOF0–SOF15, except DHT (C4), JPG (C8) and DAC (CC).
    if (
      marker >= 0xc0 &&
      marker <= 0xcf &&
      ![0xc4, 0xc8, 0xcc].includes(marker)
    )
      return {
        height: (bytes[i + 5] << 8) | bytes[i + 6],
        width: (bytes[i + 7] << 8) | bytes[i + 8],
      }
    i += 2 + ((bytes[i + 2] << 8) | bytes[i + 3])
  }
  return null
}

/** A Cover Art Archive lookup: the cover, or why there's none. */
type CaaResult =
  | { cover: Artwork; failed: false }
  /** No usable cover there: none at all, or one that isn't square. */
  | { cover: null; failed: false }
  /** MusicBrainz or the archive couldn't answer: worth asking again. */
  | { cover: null; failed: true }

/**
 * The album's front cover from the Cover Art Archive, by MusicBrainz release
 * group. The MBID comes from record_facts_cache, or else from MusicBrainz
 * through its one-a-second queue (recordFactsFor caches the answer for the
 * listening room too). No cover on a miss, and for a cover that isn't
 * square (a CD's, often photographed in its case), so the streaming
 * services' artwork is used instead. A failure says so, so that it isn't
 * remembered as "no cover". Never throws.
 */
async function caaCover(ids: ArtworkIds, title: string): Promise<CaaResult> {
  const none = { cover: null, failed: false } as const
  const failed = { cover: null, failed: true } as const
  try {
    const facts = await recordFactsFor(ids.masterId ?? undefined, ids.releaseId)
    if (!facts) return failed
    if (!facts.mbid) return none
    const base = `https://coverartarchive.org/release-group/${encodeURIComponent(facts.mbid)}`
    // A release group with a front cover redirects to the image; without
    // one it answers 404. The small thumbnail (about 20 KB) both proves the
    // link works and gives the cover's shape.
    const res = await fetch(`${base}/front-250`, {
      signal: AbortSignal.timeout(CAA_TIMEOUT_MS),
    })
    if (res.status === 404) return none
    if (!res.ok) return failed
    const size = jpegSize(new Uint8Array(await res.arrayBuffer()))
    if (
      size &&
      Math.min(size.width, size.height) / Math.max(size.width, size.height) <
        MIN_SQUARENESS
    )
      return none
    return {
      cover: {
        url: `${base}/front-500`,
        thumb: `${base}/front-250`,
        source: 'caa',
        id: facts.mbid,
        // The cache keeps no release-group title; this is the same album.
        name: title,
      },
      failed: false,
    }
  } catch {
    // A timeout or a network error.
    return failed
  }
}

function editionPhrase(tokens: string[]): string {
  const anniversary = tokens.find((t) => t.startsWith('anniversary:'))
  return anniversary ? `${anniversary.split(':')[1]}th anniversary` : tokens[0]
}

/**
 * Finds the album cover and, for special editions, an edition-specific one.
 * `editionText` is everything else that might name the edition (format text
 * and descriptions). With `ids`, the Cover Art Archive is asked first for
 * the regular cover; then Spotify, then Apple, only for what's still
 * missing. A Cover Art Archive
 * cover has no tracklist, so callers needing track lengths search again
 * without `ids`. `knownAlbum` is the regular cover when it's already known
 * (from another pressing of the album), so only an edition's own cover is
 * searched for. The result is incomplete whenever Spotify was needed and
 * couldn't answer, so it's asked again later. Throws only if every streaming source tried
 * errored and nothing was found, so a transient outage doesn't get cached as
 * "no artwork".
 */
export async function findArtwork(
  artist: string,
  title: string,
  editionText = '',
  ids?: ArtworkIds,
  knownAlbum?: Artwork | null,
): Promise<ArtworkResult> {
  const wanted = editionTokens(`${title} ${editionText}`)
  const base = matchKey(title)
  type Hit = Artwork & { artists: string[] }
  const isAlbum = (c: Hit) =>
    c.artists.some((a) => sameArtist(artist, a)) && matchKey(c.name) === base
  const isEdition = (c: Hit) =>
    isAlbum(c) && editionTokens(c.name).some((t) => wanted.includes(t))
  const strip = ({ artists: _artists, ...art }: Hit): Artwork => art

  let album: Hit | undefined = knownAlbum
    ? { ...knownAlbum, artists: [artist] }
    : undefined
  let edition: Hit | undefined
  const done = () => !!album && (!wanted.length || !!edition)

  let streamingTried = 0
  let streamingFailed = 0
  /** Searches one streaming service; false if it couldn't answer. */
  async function searchOn(
    search: (q: string) => Promise<Hit[]>,
  ): Promise<boolean> {
    streamingTried++
    try {
      const queries = [`${searchTitle(title)} ${artist}`]
      // Editions are often missing from a plain search; ask for them by name too.
      if (wanted.length)
        queries.push(`${searchTitle(title)} ${editionPhrase(wanted)} ${artist}`)
      for (const q of queries) {
        const found = await search(q)
        // Prefer the plain album ("Jar") over an edition ("Jar (Deluxe)") for the regular cover.
        album ??=
          found.find((c) => isAlbum(c) && !editionTokens(c.name).length) ??
          found.find(isAlbum)
        if (wanted.length) edition ??= found.find(isEdition)
      }
      return true
    } catch (e) {
      streamingFailed++
      if (!(e instanceof SpotifyPausedError))
        console.warn('[artwork]', (e as Error).message, artist, title)
      return false
    }
  }

  // The Cover Art Archive first: no key and no quota. Only ever the regular
  // cover: an edition's own artwork isn't told apart there, so editions
  // still look on the streaming services below.
  let caaFailed = false
  if (!album && ids) {
    const caa = await caaCover(ids, title)
    if (caa.cover) album = { ...caa.cover, artists: [artist] }
    caaFailed = caa.failed
  }
  // Spotify next, only when still needed: its quota is the tightest.
  const spotifyAnswered = done() || (await searchOn(spotifySearch))
  const appleAnswered = done() || (await searchOn(itunesSearch))

  if (!album && streamingTried && streamingFailed === streamingTried)
    throw new Error('Artwork sources unavailable')
  return {
    album: album ? strip(album) : null,
    edition: edition ? strip(edition) : null,
    complete: spotifyAnswered && (done() || (!caaFailed && appleAnswered)),
  }
}

export type StreamedTrack = { name: string; sec: number }

type StreamingArtwork = Artwork & { source: Exclude<Artwork['source'], 'caa'> }

/** The album when it's a streaming one; a Cover Art Archive scan has no tracks. */
const streamingOnly = (art: Artwork | null): StreamingArtwork | null =>
  art && art.source !== 'caa' ? (art as StreamingArtwork) : null

/** Tracklists fetched lately, by source and album id: an album's don't change. */
const tracksMemo = new Map<string, Promise<StreamedTrack[] | null>>()
const TRACKS_MEMO_MAX = 200

/**
 * A streaming album's tracks, in album order, with lengths in seconds. Null
 * for a Cover Art Archive cover, which has no tracklist: its id is a
 * MusicBrainz one that no track endpoint knows. Remembered for the life of
 * the server instance, so the runtime and the per-track lengths of one
 * record share a request. Throws SpotifyPausedError while Spotify is
 * rate limited.
 */
export function albumTracks(
  art: Pick<Artwork, 'id' | 'source'>,
): Promise<StreamedTrack[] | null> {
  const key = `${art.source}:${art.id}`
  let tracks = tracksMemo.get(key)
  if (!tracks) {
    if (tracksMemo.size >= TRACKS_MEMO_MAX)
      tracksMemo.delete(tracksMemo.keys().next().value!)
    tracks = fetchAlbumTracks(art)
    tracksMemo.set(key, tracks)
    // A failure isn't an answer: ask again next time.
    tracks.catch(() => tracksMemo.delete(key))
  }
  return tracks
}

async function fetchAlbumTracks(
  art: Pick<Artwork, 'id' | 'source'>,
): Promise<StreamedTrack[] | null> {
  if (art.source === 'caa') return null
  if (art.source === 'spotify') {
    const res = await spotifyGet(
      `https://api.spotify.com/v1/albums/${encodeURIComponent(art.id)}/tracks?limit=50`,
    )
    if (!res) return []
    // Thrown, not an empty list, so a passing error isn't remembered.
    if (!res.ok) throw new Error(`Spotify album tracks failed (${res.status})`)
    const data = (await res.json()) as {
      items?: Array<{ name?: string; duration_ms?: number }>
    }
    return (data.items ?? []).map((t) => ({
      name: t.name ?? '',
      sec: Math.round((t.duration_ms ?? 0) / 1000),
    }))
  }
  const res = await fetch(
    `https://itunes.apple.com/lookup?id=${encodeURIComponent(art.id)}&entity=song`,
  )
  if (!res.ok) throw new Error(`iTunes album lookup failed (${res.status})`)
  const data = (await res.json()) as {
    results?: Array<{
      wrapperType: string
      trackName?: string
      discNumber?: number
      trackNumber?: number
      trackTimeMillis?: number
    }>
  }
  return (data.results ?? [])
    .filter((r) => r.wrapperType === 'track')
    .sort(
      (a, b) =>
        (a.discNumber ?? 1) - (b.discNumber ?? 1) ||
        (a.trackNumber ?? 0) - (b.trackNumber ?? 0),
    )
    .map((t) => ({
      name: t.trackName ?? '',
      sec: Math.round((t.trackTimeMillis ?? 0) / 1000),
    }))
}

/** Track lengths of a streaming album in seconds, in album order. */
export async function albumTrackLengths(
  art: Pick<Artwork, 'id' | 'source'>,
): Promise<number[]> {
  return ((await albumTracks(art)) ?? []).map((t) => t.sec)
}

/**
 * Words in a "(…)" or " - …" tag that make it a different recording, with a
 * different length: an instrumental isn't the album take. "(2011 Remaster)"
 * or "(Mono)" are the same recording and don't count.
 */
const RECORDING_TAGS: Array<[RegExp, string]> = [
  [/\binstrumental\b/i, 'instrumental'],
  [/\bacoustic\b/i, 'acoustic'],
  [/\bdemo\b/i, 'demo'],
  [/\blive\b/i, 'live'],
  [/\bremix\b/i, 'remix'],
  [/\balternat(e|ive)\b/i, 'alternate'],
  [/\b(radio |single )?edit\b/i, 'edit'],
  // Only when nothing more specific is named (see songKey).
  [/\bversion\b/i, 'version'],
]

const PART_NUMBERS: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  i: 1,
  ii: 2,
  iii: 3,
  iv: 4,
  v: 5,
  vi: 6,
}
/**
 * "- Part 1", ", Pt. 1", "(Part I)", "Part One", "Partie 1", "Teil 1": the
 * same part written differently by Discogs and streaming services.
 */
const PART =
  /\s*[-,:]?\s*[([]?\b(?:part|pt|partie|parte|teil)\b\.?\s*(\d+|one|two|three|four|five|six|i{1,3}|iv|vi?)\b[)\]]?/i

/**
 * A song title's comparison key. Discogs credits guests in the title
 * ("Myself In The Way Feat. Brendan Yates") and Spotify tags reissues on the
 * end ("Song - 2011 Remaster"); neither changes the song. A tag naming
 * another recording ("(Instrumental)", "- Live at …") is kept, so a deluxe
 * edition's instrumental doesn't get the album take's length.
 */
export function songKey(title: string): string {
  const feat = title.replace(/\s+(feat\.?|ft\.?|featuring)\s.*$/i, '')
  // Taken out before anything else, since brackets are dropped below and
  // "(Part 1)" and "(Part 2)" must stay apart.
  const part = PART.exec(feat)
  const partNo = part
    ? (PART_NUMBERS[part[1].toLowerCase()] ?? Number(part[1]))
    : null
  const name = part ? feat.replace(PART, ' ') : feat
  const tags = [
    ...[...name.matchAll(/[([]([^)\]]*)[)\]]/g)].map((m) => m[1]),
    /\s+-\s+(.+)$/.exec(name)?.[1] ?? '',
  ]
  const found = RECORDING_TAGS.filter(([re]) =>
    tags.some((t) => re.test(t)),
  ).map(([, tag]) => tag)
  // "Alternate Version" is just alternate; "Juno Version" stays a version.
  const recording =
    found.length > 1 ? found.filter((t) => t !== 'version') : found
  const base = matchKey(
    name.replace(
      /\s+-\s+[^-]*\b(remaster(ed)?|version|mix|edit|mono|stereo|live|demo|bonus|instrumental|acoustic|alternat(e|ive)|remix)\b[^-]*$/i,
      '',
    ),
  )
  const key = partNo ? `${base}#${partNo}` : base
  return recording.length ? `${key}~${recording.join('~')}` : key
}

/**
 * One song's length, found by title and artist on Spotify: for tracks the
 * album lookup and Apple couldn't place (a split EP, a vinyl-only bonus
 * track). Null when there's no clear match. Throws SpotifyPausedError while
 * Spotify is rate limited.
 */
export async function spotifyTrackSeconds(
  artist: string,
  title: string,
): Promise<number | null> {
  const res = await spotifyGet(
    `https://api.spotify.com/v1/search?type=track&limit=10&q=${encodeURIComponent(
      `track:${searchTitle(title.replace(/\s+(feat\.?|ft\.?|featuring)\s.*$/i, ''))} artist:${artist}`,
    )}`,
  )
  if (!res?.ok) return null
  const data = (await res.json()) as {
    tracks?: {
      items?: Array<{
        name: string
        duration_ms: number
        artists: Array<{ name: string }>
      }>
    }
  }
  const want = songKey(title)
  const hit = (data.tracks?.items ?? []).find(
    (t) =>
      songKey(t.name) === want &&
      t.artists.some((a) => sameArtist(artist, a.name)),
  )
  return hit ? Math.round(hit.duration_ms / 1000) : null
}

/** An artist's songs on Apple, with lengths: up to 200, in one request. */
export async function itunesArtistSongs(
  artist: string,
): Promise<Array<StreamedTrack & { artist: string }>> {
  const res = await fetch(
    `https://itunes.apple.com/search?term=${encodeURIComponent(artist)}&entity=song&attribute=artistTerm&limit=200`,
  )
  if (!res.ok) throw new Error(`iTunes song search failed (${res.status})`)
  const data = (await res.json()) as {
    results?: Array<{
      wrapperType?: string
      artistName?: string
      trackName?: string
      trackTimeMillis?: number
    }>
  }
  return (data.results ?? [])
    .filter((r) => r.wrapperType === 'track' && r.trackName)
    .map((r) => ({
      artist: r.artistName ?? '',
      name: r.trackName ?? '',
      sec: Math.round((r.trackTimeMillis ?? 0) / 1000),
    }))
}

/** Artists whose songs are fetched from Apple for one record (a split has several). */
const MAX_ITUNES_ARTISTS = 4
/**
 * Songs looked up one by one on Spotify at most, after the album and Apple:
 * Spotify's quota is the tightest, and what's left by then is usually not
 * on streaming at all.
 */
const MAX_SPOTIFY_SONG_SEARCHES = 8

export type StreamingSource = 'spotify' | 'itunes'

export type TrackLengths = {
  source: StreamingSource
  lengths: Array<{ position: string; sec: number; source: StreamingSource }>
  /** The streaming album they came from; null when found song by song. */
  album: string | null
}

/**
 * Lengths for the vinyl tracks Discogs has no time for, matched by song
 * title: from the streaming `album` first, then the artist's songs on Apple
 * (one request per artist), then a Spotify search per song for the few
 * still missing. Titles, not positions, because vinyl and streaming
 * tracklists differ (a side-C bonus track, a single left off, a different
 * order). `found` is null when nothing was; `complete` is false when a
 * source failed or Spotify was rate limited, so the miss can be retried.
 */
export async function findMissingTrackLengths(
  artist: string,
  album: Artwork | null,
  vinylTracks: Array<{
    position: string
    title: string
    duration: string
    /** The track's own artist, on splits and compilations. */
    artist?: string
  }>,
): Promise<{ found: TrackLengths | null; complete: boolean }> {
  const missing = vinylTracks.filter((t) => trackSeconds(t.duration) === 0)
  if (!missing.length) return { found: null, complete: true }
  let complete = true
  // A Cover Art Archive cover has no tracks; the songs are searched one by one.
  const streamingAlbum = streamingOnly(album)
  let streamed: StreamedTrack[] = []
  if (streamingAlbum)
    try {
      streamed = (await albumTracks(streamingAlbum)) ?? []
    } catch {
      complete = false
    }
  const lengths: TrackLengths['lengths'] = []
  const used = new Set<number>()
  for (const t of missing) {
    const key = songKey(t.title)
    const i = streamed.findIndex(
      (s, j) => !used.has(j) && s.sec > 0 && songKey(s.name) === key,
    )
    if (i < 0) continue
    used.add(i)
    lengths.push({
      position: t.position,
      sec: streamed[i].sec,
      source: streamingAlbum!.source,
    })
  }
  // Same album, titles written another way (another script, another
  // language): fall back to album order when no title matched at all.
  if (
    !lengths.length &&
    streamingAlbum &&
    streamed.length >= vinylTracks.length
  )
    vinylTracks.forEach((t, i) => {
      if (trackSeconds(t.duration) === 0 && streamed[i].sec > 0)
        lengths.push({
          position: t.position,
          sec: streamed[i].sec,
          source: streamingAlbum.source,
        })
    })
  const fromAlbum = lengths.length

  const placed = new Set(lengths.map((l) => l.position))
  const unplaced = () => missing.filter((t) => !placed.has(t.position))
  const place = (position: string, sec: number, source: StreamingSource) => {
    placed.add(position)
    lengths.push({ position, sec, source })
  }

  // Apple next: one search brings back the artist's songs to match against.
  const byArtist = new Map<string, typeof missing>()
  for (const t of unplaced()) {
    const a = t.artist || artist
    byArtist.set(a, [...(byArtist.get(a) ?? []), t])
  }
  for (const [a, tracks] of [...byArtist].slice(0, MAX_ITUNES_ARTISTS)) {
    let songs: Awaited<ReturnType<typeof itunesArtistSongs>>
    try {
      songs = await itunesArtistSongs(a)
    } catch {
      complete = false
      continue
    }
    for (const t of tracks) {
      const want = songKey(t.title)
      const hit = songs.find(
        (s) => s.sec > 0 && songKey(s.name) === want && sameArtist(a, s.artist),
      )
      if (hit) place(t.position, hit.sec, 'itunes')
    }
  }

  // Spotify last, one song at a time, stopping if it starts rate limiting.
  for (const t of unplaced().slice(0, MAX_SPOTIFY_SONG_SEARCHES)) {
    try {
      const sec = await spotifyTrackSeconds(t.artist || artist, t.title)
      if (sec) place(t.position, sec, 'spotify')
    } catch (e) {
      complete = false
      if (e instanceof SpotifyPausedError) break
    }
  }

  if (!lengths.length) return { found: null, complete }
  const counts = { spotify: 0, itunes: 0 }
  for (const l of lengths) counts[l.source]++
  return {
    found: {
      source:
        fromAlbum && streamingAlbum
          ? streamingAlbum.source
          : counts.itunes > counts.spotify
            ? 'itunes'
            : 'spotify',
      lengths,
      album: fromAlbum && streamingAlbum ? streamingAlbum.name : null,
    },
    complete,
  }
}

/** findMissingTrackLengths' lengths alone, null when none were found. */
export async function missingTrackLengths(
  ...args: Parameters<typeof findMissingTrackLengths>
): Promise<TrackLengths | null> {
  return (await findMissingTrackLengths(...args)).found
}

/**
 * A cover or a set of streaming track lengths, once found, is kept: the
 * monthly refresh is for prices and counts, which change. A miss is looked
 * up again after this long, in case the album has reached a service since.
 */
export const LOOKUP_RETRY_DAYS = 90

/** A track as the releases table stores it. */
export type StoredTrack = {
  position?: string
  title?: string
  duration?: string
  /** Set when the length came from a streaming service, not Discogs. */
  source?: StreamingSource
  bonus?: true
}

/**
 * Lengths a previous lookup found for the tracks Discogs still has no time
 * for, matched by position and title, so the refresh needn't search again.
 */
export function storedTrackLengths(
  stored: StoredTrack[] | null,
  tracks: Array<{ position: string; title: string; duration?: string }>,
): TrackLengths | null {
  const byTrack = new Map(
    (stored ?? [])
      .filter((t) => t.source && t.duration)
      .map((t) => [`${t.position}\u0000${t.title}`, t] as const),
  )
  const lengths: TrackLengths['lengths'] = []
  for (const t of tracks) {
    if (trackSeconds(t.duration)) continue
    const s = byTrack.get(`${t.position}\u0000${t.title}`)
    const sec = trackSeconds(s?.duration ?? '')
    if (s?.source && sec)
      lengths.push({ position: t.position, sec, source: s.source })
  }
  if (!lengths.length) return null
  const itunes = lengths.filter((l) => l.source === 'itunes').length
  return {
    source: itunes * 2 > lengths.length ? 'itunes' : 'spotify',
    lengths,
    album: null,
  }
}

/**
 * Total length of a streaming album in seconds, used when Discogs has no
 * track times. If the vinyl's track count is known, only that many tracks are
 * summed, so digital bonus tracks don't inflate it. Null if unavailable,
 * and always for a Cover Art Archive cover, which has no tracklist.
 */
export async function albumDurationSec(
  art: Pick<Artwork, 'id' | 'source'>,
  vinylTrackCount?: number,
): Promise<number | null> {
  if (art.source === 'caa') return null
  const lengths = await albumTrackLengths(art)
  if (!lengths.length) return null
  const counted =
    vinylTrackCount && lengths.length >= vinylTrackCount
      ? lengths.slice(0, vinylTrackCount)
      : lengths
  const total = counted.reduce((a, b) => a + b, 0)
  return total > 0 ? total : null
}
