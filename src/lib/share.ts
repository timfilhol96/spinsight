// What a shared Year in Vinyl link shows before it's opened: the title,
// description and picture that chat apps and social sites put in the preview.
// The page's <head> tags and the picture (/api/og/wrapped/...) both read this.
import type { Profile } from '#/lib/records'
import { SITE_URL } from '#/lib/site'
import { yearInVinyl, yearsWithAdditions } from '#/lib/stats'
import { isColoredVinyl, recordTheme } from '#/lib/vinyl-color'
import type { VinylLook } from '#/lib/vinyl-color'

export type WrappedShare = {
  username: string
  name: string
  year: number
  count: number
  colored: number
  topStyle: string | null
  topArtist: string | null
  peakMonth: string | null
  totalSec: number
  /** Sleeve colours: the year's first coloured record, else the shop's. */
  theme: { primary: string; secondary: string; ink: string }
  /** The disc on the card: that coloured record, else the latest addition. */
  disc: { look: VinylLook | null; cover: string | null }
  /** A few of the year's covers, newest first. */
  covers: string[]
}

const SHOP_THEME = { primary: '#b5462a', secondary: '#d9a441', ink: '#fff7ec' }

/** The year a wrapped link shows: the one asked for, else the latest. */
export function wrappedYear(
  profile: Profile,
  requested: number | undefined,
): number | null {
  const years = yearsWithAdditions(profile.records)
  return requested && years.includes(requested) ? requested : (years[0] ?? null)
}

export function wrappedShare(
  profile: Profile,
  year: number,
): WrappedShare | null {
  const w = yearInVinyl(profile.records, year)
  if (!w.count) return null
  const signature = w.records.find((r) => isColoredVinyl(r.look)) ?? null
  const latest = w.records.at(-1) ?? null
  const covers = [
    ...new Set(
      [...w.records]
        .reverse()
        .map((r) => r.coverImage ?? r.thumb)
        .filter((c): c is string => !!c),
    ),
  ]
  return {
    username: profile.username,
    name: profile.displayName?.split(' ')[0] || profile.username,
    year,
    count: w.count,
    colored: w.colored,
    topStyle: w.topStyle?.name ?? null,
    topArtist: w.topArtist && w.topArtist.count > 1 ? w.topArtist.name : null,
    peakMonth: w.peakMonth,
    totalSec: w.totalSec,
    theme: recordTheme(signature?.look) ?? SHOP_THEME,
    disc: signature
      ? { look: signature.look, cover: signature.coverImage ?? signature.thumb }
      : { look: null, cover: latest?.coverImage ?? latest?.thumb ?? null },
    covers: covers.slice(0, 6),
  }
}

const plural = (n: number, one: string, many = `${one}s`) =>
  `${n.toLocaleString('en')} ${n === 1 ? one : many}`

export function wrappedTitle(s: WrappedShare): string {
  return `${s.name}'s ${s.year} in vinyl`
}

export function wrappedDescription(s: WrappedShare): string {
  const parts = [
    `${plural(s.count, 'record')} added in ${s.year}` +
      (s.colored ? `, ${s.colored} on coloured vinyl.` : '.'),
  ]
  if (s.topStyle) parts.push(`Top style: ${s.topStyle}.`)
  if (s.topArtist) parts.push(`Most bought: ${s.topArtist}.`)
  return parts.join(' ')
}

/** Short, stable hash so a changed year gets a fresh preview, not a cached one. */
function version(s: WrappedShare): string {
  const key = JSON.stringify([
    s.name,
    s.count,
    s.colored,
    s.topStyle,
    s.topArtist,
    s.peakMonth,
    s.totalSec,
    s.theme,
    s.disc.cover,
    s.covers,
  ])
  let h = 5381
  for (let i = 0; i < key.length; i++) h = ((h * 33) ^ key.charCodeAt(i)) >>> 0
  return h.toString(36)
}

export function wrappedPageUrl(s: WrappedShare): string {
  return `${SITE_URL}/u/${encodeURIComponent(s.username)}/wrapped?year=${s.year}`
}

export function wrappedImageUrl(s: WrappedShare): string {
  return `${SITE_URL}/api/og/wrapped/${encodeURIComponent(s.username)}/${s.year}?v=${version(s)}`
}

/** <head> tags for a shared Year in Vinyl page. */
export function wrappedMeta(s: WrappedShare) {
  const title = wrappedTitle(s)
  const description = wrappedDescription(s)
  const image = wrappedImageUrl(s)
  return [
    { name: 'description', content: description },
    { property: 'og:title', content: title },
    { property: 'og:description', content: description },
    { property: 'og:url', content: wrappedPageUrl(s) },
    { property: 'og:image', content: image },
    { property: 'og:image:type', content: 'image/jpeg' },
    { property: 'og:image:width', content: '1200' },
    { property: 'og:image:height', content: '630' },
    {
      property: 'og:image:alt',
      content: `${title}: ${description}`,
    },
    { name: 'twitter:title', content: title },
    { name: 'twitter:description', content: description },
    { name: 'twitter:image', content: image },
  ]
}
