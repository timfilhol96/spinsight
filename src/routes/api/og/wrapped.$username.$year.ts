import { createFileRoute } from '@tanstack/react-router'

// The picture in a shared Year in Vinyl link's preview. Public collections
// only: a private one reads as not found, as on its page.
export const Route = createFileRoute('/api/og/wrapped/$username/$year')({
  server: {
    handlers: {
      GET: async ({ params }) => {
        const year = Number(params.year)
        if (!Number.isInteger(year))
          return new Response('Not found', { status: 404 })
        const { getProfile } = await import('#/lib/collection.functions')
        const { wrappedShare, wrappedYear } = await import('#/lib/share')
        const { renderWrappedCard } = await import('#/lib/og-wrapped.server')

        const profile = await getProfile({
          data: { username: params.username },
        })
        const share =
          profile && wrappedYear(profile, year) === year
            ? wrappedShare(profile, year)
            : null
        if (!share) return new Response('Not found', { status: 404 })

        const jpeg = await renderWrappedCard(share)
        return new Response(new Uint8Array(jpeg), {
          headers: {
            'Content-Type': 'image/jpeg',
            // Links carry a version of the year's stats (?v=), so a cached
            // picture is only reused while it's still right.
            'Cache-Control':
              'public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800',
          },
        })
      },
    },
  },
})
