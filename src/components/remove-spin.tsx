import { useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { toast } from 'sonner'
import { deletePlay } from '#/lib/collection.functions'
import { nowPlayingQuery } from '#/lib/queries'

/**
 * Removes one of the viewer's logged spins, for a play logged by mistake once
 * the toast's Undo is gone. The server only deletes the viewer's own plays.
 */
export function useRemoveSpin() {
  const qc = useQueryClient()
  const [pending, setPending] = useState(false)

  async function remove(playId: string, title: string): Promise<boolean> {
    setPending(true)
    try {
      await deletePlay({ data: { id: playId } })
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['profile'] }),
        qc.invalidateQueries({ queryKey: nowPlayingQuery.queryKey }),
      ])
      toast.success(`Removed the spin of ${title}.`)
      return true
    } catch (e) {
      toast.error(`Couldn't remove the spin: ${(e as Error).message}`)
      return false
    } finally {
      setPending(false)
    }
  }

  return { remove, pending }
}
