// The picture in a shared Year in Vinyl link's preview (1200×630): the
// page's "sleeve" redrawn for chat apps. Satori lays it out and turns the text
// into shapes (so no fonts are needed on the server), sharp makes the JPEG.
import satori from 'satori'
import sharp from 'sharp'
import frauncesBlack from '@fontsource/fraunces/files/fraunces-latin-900-normal.woff?inline'
import frauncesBlackExt from '@fontsource/fraunces/files/fraunces-latin-ext-900-normal.woff?inline'
import sansBold from '@fontsource/dm-sans/files/dm-sans-latin-700-normal.woff?inline'
import sansBoldExt from '@fontsource/dm-sans/files/dm-sans-latin-ext-700-normal.woff?inline'
import monoMedium from '@fontsource/dm-mono/files/dm-mono-latin-500-normal.woff?inline'
import monoMediumExt from '@fontsource/dm-mono/files/dm-mono-latin-ext-500-normal.woff?inline'
import logo from '../../public/logo.svg?raw'
import { formatDuration } from '#/lib/records'
import type { WrappedShare } from '#/lib/share'
import { luminance } from '#/lib/vinyl-color'

export const OG_WIDTH = 1200
export const OG_HEIGHT = 630

const fromDataUri = (uri: string) =>
  Buffer.from(uri.slice(uri.indexOf(',') + 1), 'base64')

const fonts = [
  ['Fraunces', frauncesBlack, 900],
  ['Fraunces', frauncesBlackExt, 900],
  ['DM Sans', sansBold, 700],
  ['DM Sans', sansBoldExt, 700],
  ['DM Mono', monoMedium, 500],
  ['DM Mono', monoMediumExt, 500],
].map(([name, uri, weight]) => ({
  name: name as string,
  data: fromDataUri(uri as string),
  weight: weight as 500 | 700 | 900,
  style: 'normal' as const,
}))

const LOGO = `data:image/svg+xml;base64,${Buffer.from(logo).toString('base64')}`

/**
 * A cover, shrunk and inlined. Covers come from several hosts (Cover Art
 * Archive, Apple, Spotify, Discogs, our storage); one that's slow or gone is
 * left out rather than failing the card.
 */
async function inlineImage(url: string, size: number): Promise<string | null> {
  try {
    if (!url.startsWith('https://')) return null
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Spinsight/1.0 (link preview)' },
      signal: AbortSignal.timeout(3_000),
    })
    if (!res.ok || !res.headers.get('content-type')?.startsWith('image/'))
      return null
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length > 8_000_000) return null
    const jpeg = await sharp(buf, { limitInputPixels: 40_000_000 })
      .rotate()
      .resize(size, size, { fit: 'cover' })
      .jpeg({ quality: 82 })
      .toBuffer()
    return `data:image/jpeg;base64,${jpeg.toString('base64')}`
  } catch {
    return null
  }
}

const clip = (s: string, max: number) =>
  s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s

const alpha = (hex: string, a: number) =>
  `${hex}${Math.round(a * 255)
    .toString(16)
    .padStart(2, '0')}`

function Stat({ label, value }: { label: string; value: string }) {
  // Long names (a genre, a band) step down in size rather than wrap.
  const fontSize = value.length > 18 ? 22 : value.length > 13 ? 27 : 34
  return (
    <div style={{ display: 'flex', flexDirection: 'column', width: 270 }}>
      <div
        style={{
          fontFamily: 'DM Mono',
          fontSize: 15,
          letterSpacing: 2.5,
          textTransform: 'uppercase',
          opacity: 0.75,
        }}
      >
        {label}
      </div>
      <div
        style={{
          marginTop: 4,
          fontFamily: 'DM Sans',
          fontWeight: 700,
          fontSize,
          lineHeight: '42px',
          whiteSpace: 'nowrap',
        }}
      >
        {value}
      </div>
    </div>
  )
}

function Disc({
  share,
  label,
  size,
}: {
  share: WrappedShare
  label: string | null
  size: number
}) {
  const colors = share.disc.look?.colors.length
    ? share.disc.look.colors
    : ['#141010']
  const base = colors[0]
  const light = luminance(base) > 0.45
  const groove = light ? 'rgba(0,0,0,0.10)' : 'rgba(255,255,255,0.08)'
  const fill =
    colors.length > 1
      ? `linear-gradient(135deg, ${colors.slice(0, 3).join(', ')})`
      : base
  const labelSize = size * 0.36
  return (
    <div
      style={{
        position: 'relative',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: size,
        height: size,
        borderRadius: size,
        backgroundColor: base,
        backgroundImage: colors.length > 1 ? fill : undefined,
        boxShadow: '0 30px 60px rgba(0,0,0,0.35)',
      }}
    >
      {[0.94, 0.86, 0.78, 0.7, 0.62, 0.54, 0.46].map((f) => (
        <div
          key={f}
          style={{
            position: 'absolute',
            top: (size * (1 - f)) / 2,
            left: (size * (1 - f)) / 2,
            width: size * f,
            height: size * f,
            borderRadius: size,
            border: `2px solid ${groove}`,
          }}
        />
      ))}
      <div
        style={{
          position: 'relative',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: labelSize,
          height: labelSize,
          borderRadius: labelSize,
          overflow: 'hidden',
          backgroundColor: share.theme.primary,
        }}
      >
        {label && (
          <img
            src={label}
            width={labelSize}
            height={labelSize}
            style={{ position: 'absolute', top: 0, left: 0 }}
          />
        )}
        <div
          style={{
            width: 16,
            height: 16,
            borderRadius: 16,
            backgroundColor: '#1b120c',
            border: '2px solid rgba(255,255,255,0.35)',
          }}
        />
      </div>
    </div>
  )
}

function Card({
  share,
  covers,
  label,
}: {
  share: WrappedShare
  covers: string[]
  label: string | null
}) {
  const { primary, secondary, ink } = share.theme
  const stats: Array<[string, string]> = [
    ['Records added', share.count.toLocaleString('en')],
  ]
  if (share.colored)
    stats.push(['Coloured', share.colored.toLocaleString('en')])
  if (share.topGenre) stats.push(['Top genre', clip(share.topGenre, 22)])
  if (share.topArtist) stats.push(['Most bought', clip(share.topArtist, 22)])
  if (share.peakMonth) stats.push(['Busiest month', share.peakMonth])
  const music = formatDuration(share.totalSec)
  if (music) stats.push(['New music', music])

  // Up to three covers fanned over the disc, newest on top.
  const fan = covers.slice(0, 3).reverse()
  const angles = [-14, -4, 7].slice(3 - fan.length)

  return (
    <div
      style={{
        position: 'relative',
        display: 'flex',
        width: OG_WIDTH,
        height: OG_HEIGHT,
        overflow: 'hidden',
        color: ink,
        backgroundColor: primary,
        backgroundImage: `linear-gradient(135deg, ${primary} 0%, ${alpha(primary, 0.8)} 50%, ${secondary} 100%)`,
      }}
    >
      <div
        style={{
          position: 'absolute',
          right: -150,
          bottom: -170,
          display: 'flex',
        }}
      >
        <Disc share={share} label={label} size={600} />
      </div>
      {fan.map((src, i) => (
        <img
          key={src}
          src={src}
          width={250}
          height={250}
          style={{
            position: 'absolute',
            top: 70 + i * 14,
            right: 330 - i * 110,
            borderRadius: 6,
            transform: `rotate(${angles[i]}deg)`,
            boxShadow: '0 20px 40px rgba(0,0,0,0.35)',
          }}
        />
      ))}

      <div
        style={{
          position: 'relative',
          display: 'flex',
          flexDirection: 'column',
          flexGrow: 1,
          padding: '56px 64px 50px',
        }}
      >
        <div
          style={{
            fontFamily: 'DM Mono',
            fontSize: 20,
            letterSpacing: 4,
            textTransform: 'uppercase',
            opacity: 0.85,
          }}
        >
          {`${clip(share.name, 16)}'s year in vinyl`}
        </div>
        <div
          style={{
            marginTop: 2,
            fontFamily: 'Fraunces',
            fontWeight: 900,
            fontSize: 164,
            lineHeight: 1,
            letterSpacing: -4,
          }}
        >
          {share.year}
        </div>

        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            marginTop: 'auto',
            width: 540,
            rowGap: 20,
          }}
        >
          {stats.slice(0, 4).map(([l, v]) => (
            <Stat key={l} label={l} value={v} />
          ))}
        </div>

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            marginTop: 30,
            gap: 12,
          }}
        >
          <img src={LOGO} width={34} height={34} />
          <div
            style={{
              fontFamily: 'Fraunces',
              fontWeight: 900,
              fontSize: 26,
            }}
          >
            Spinsight
          </div>
        </div>
      </div>
    </div>
  )
}

/** The preview card as a JPEG. */
export async function renderWrappedCard(share: WrappedShare): Promise<Buffer> {
  const [label, ...covers] = await Promise.all([
    share.disc.cover ? inlineImage(share.disc.cover, 240) : null,
    ...share.covers.slice(0, 5).map((c) => inlineImage(c, 500)),
  ])
  const svg = await satori(
    <Card
      share={share}
      covers={covers.filter((c): c is string => !!c)}
      label={label ?? null}
    />,
    { width: OG_WIDTH, height: OG_HEIGHT, fonts },
  )
  return sharp(Buffer.from(svg)).jpeg({ quality: 86 }).toBuffer()
}
