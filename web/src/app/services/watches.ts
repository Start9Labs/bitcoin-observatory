import type { TxDetail } from '@bitcoin-ui/scene/api'

export interface Watch {
  /** Its transaction and when it was added, which tells it from an earlier watch of the same one. */
  readonly id: string
  readonly txid: string
  /** Unix milliseconds. */
  readonly since: number
  /** The block that holds it; null until it is mined. */
  readonly block: { readonly height: number; readonly hash: string } | null
  /** Whether the node could not find it when last asked. */
  readonly missing: boolean
}

export function afterRead(
  watch: Watch,
  tx: Pick<TxDetail, 'height' | 'confirmations' | 'blockHash'> | null,
): Watch {
  if (watch.block) return watch
  return {
    ...watch,
    // Bitcoin still names the block of a transaction it holds only in a stale one, with no confirmations.
    block:
      tx?.blockHash && tx.height !== null && tx.confirmations > 0
        ? { height: tx.height, hash: tx.blockHash }
        : null,
    missing: !tx,
  }
}

/** Whether a watched transaction has been mined, in a block that is not in `rung`, which gains it. */
export function rings(
  before: readonly Watch[],
  after: readonly Watch[],
  rung: Set<string>,
) {
  let ring = false
  for (const { id, block } of after) {
    if (!block || rung.has(block.hash)) continue
    rung.add(block.hash)
    ring ||= before.some(watch => watch.id === id)
  }
  return ring
}
