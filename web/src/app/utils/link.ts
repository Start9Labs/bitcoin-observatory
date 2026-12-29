import type { UrlSegment } from '@angular/router'

import type { Selected } from '../services/selection.service'

const TX_PATH = 'tx'
const ADDRESS_PATH = 'address'

export function fromLink(segments: readonly UrlSegment[]): Selected | null {
  if (segments.length !== 2) return null
  const [{ path }, { path: id }] = segments
  if (path === TX_PATH && /^[\da-f]{64}$/i.test(id))
    return { kind: 'tx', txid: id.toLowerCase() }
  if (path === ADDRESS_PATH) return { kind: 'bitcoinAddress', address: id }
  return null
}

export const toLink = (selected: Selected | null) =>
  selected?.kind === 'tx'
    ? ['/', TX_PATH, selected.txid]
    : selected?.kind === 'bitcoinAddress'
      ? ['/', ADDRESS_PATH, selected.address]
      : ['/']
