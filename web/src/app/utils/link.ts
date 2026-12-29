import type { Params, UrlMatchResult, UrlSegment } from '@angular/router'

import type { Selected } from '../services/selection.service'

/** Matches the page itself, `/tx/<id>` and `/address/<address>`: the paths wallets use for a block explorer. */
export function matchCard(consumed: UrlSegment[]): UrlMatchResult | null {
  const [kind, id] = consumed
  if (!kind) return { consumed }
  return consumed.length === 2 && ['tx', 'address'].includes(kind.path)
    ? { consumed, posParams: { [kind.path]: id } }
    : null
}

export const fromLink = ({ tx, address }: Params): Selected | null =>
  /^[\da-f]{64}$/i.test(tx)
    ? { kind: 'tx', txid: tx.toLowerCase() }
    : address
      ? { kind: 'bitcoinAddress', address }
      : null

export const toLink = (selected: Selected | null) =>
  selected?.kind === 'tx'
    ? ['/tx', selected.txid]
    : selected?.kind === 'bitcoinAddress'
      ? ['/address', selected.address]
      : ['/']
