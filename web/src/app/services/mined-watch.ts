import type { TxDetail } from '@bitcoin-ui/scene/api'

export interface WatchedTx {
  /** The tip when it was last asked for. */
  readonly readAt: string | undefined
  readonly mined: boolean
}

type Read = Pick<TxDetail, 'height' | 'confirmations' | 'blockHash'>

/** Decides from each read of a transaction whether it has been mined, and whether that calls for a sound. */
export class MinedWatch {
  /** Reserves one cue per block across retries, including while muted. */
  private readonly announced = new Set<string>()

  observe(
    before: WatchedTx | undefined,
    tx: Read | null,
    readAt: string | undefined,
  ) {
    const waiting = tx?.height === null
    if (!before && !waiting) return null
    // Bitcoin still names the block of a transaction it holds only in a stale one, with no confirmations.
    const block = tx && tx.confirmations > 0 ? tx.blockHash : null
    const sound = !!block && !before?.mined && !this.announced.has(block)
    if (sound) this.announced.add(block)
    return {
      state: { readAt, mined: !waiting && (!!block || !!before?.mined) },
      sound,
    }
  }
}
