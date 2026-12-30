import type { TxDetail } from '@bitcoin-ui/scene/api'

export interface Watch {
  readonly txid: string
  /** The block that holds it; null until it is mined. */
  readonly height: number | null
  /** Whether the node could not find it when last asked. */
  readonly missing: boolean
}

export const isMined = ({ height }: Watch) => height !== null

export function afterRead(
  watch: Watch,
  tx: Pick<TxDetail, 'height' | 'confirmations'> | null,
): Watch {
  if (isMined(watch)) return watch
  return {
    txid: watch.txid,
    // Bitcoin still names the block of a transaction it holds only in a stale one, with no confirmations.
    height: tx && tx.confirmations > 0 ? tx.height : null,
    missing: !tx,
  }
}

/** Whether a waiting transaction has been mined, in a block that no earlier one already rang for. */
export function rings(before: readonly Watch[], after: readonly Watch[]) {
  const rung = new Set(before.map(({ height }) => height))
  return after.some(
    watch =>
      isMined(watch) &&
      !rung.has(watch.height) &&
      before.some(({ txid }) => txid === watch.txid),
  )
}
