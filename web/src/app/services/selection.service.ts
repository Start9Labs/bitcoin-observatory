import {
  computed,
  effect,
  inject,
  linkedSignal,
  Service,
  resource,
  signal,
  untracked,
} from '@angular/core'
import { ActivatedRoute, Router } from '@angular/router'
import type { Pick } from '@bitcoin-ui/scene/contract'
import { addressDetail, mempoolDetail, txDetail } from '@bitcoin-ui/scene/feed'
import { interval, take } from 'rxjs'

import { fromLink, toLink } from '../utils/link'
import { isAwaitingRetry, refresh, retryRefused } from '../utils/refusal'
import { AuthService } from './auth.service'
import { FeedService } from './feed.service'

export type Selected =
  | Exclude<Pick, { kind: 'blocks' }>
  | { kind: 'tx'; txid: string }
  | { kind: 'bitcoinAddress'; address: string }

const TRAIL = 20
const LOOK_AGAIN_MS = 10_000
const LOOKS = 12

const isSector = ({ kind }: Selected) => kind === 'network' || kind === 'era'

/** The one thing in focus: its card is open and the scene flies to it. */
@Service({ autoProvided: false })
export class SelectionService {
  private readonly auth = inject(AuthService)
  private readonly store = inject(FeedService)
  private readonly router = inject(Router)

  private readonly addrsVersion = computed(
    () => this.store.state()?.addrs.version,
  )

  /** The open card last, after the cards it was reached through. A network address is known by its index, which names another one in the next list. */
  private readonly trail = linkedSignal<
    number | undefined,
    readonly Selected[]
  >({
    source: this.addrsVersion,
    computation: (_, previous) =>
      previous?.value.at(-1)?.kind === 'address'
        ? []
        : (previous?.value.filter(({ kind }) => kind !== 'address') ?? []),
  })

  readonly selected = computed(() => this.trail().at(-1) ?? null)
  private readonly txid = computed((selected = this.selected()) =>
    selected?.kind === 'tx' ? selected.txid : undefined,
  )
  /** What the pointer is over in the scene. */
  readonly hovered = signal<Pick | null>(null)
  /** What a control under the pointer or the keyboard stands for. */
  readonly pointed = signal<Pick | null>(null)

  readonly nested = computed(() => this.trail().length > 1)

  readonly tx = resource({
    params: this.txid,
    loader: ({ params, abortSignal }) =>
      this.auth.guard(txDetail(params, '', abortSignal), abortSignal),
  })

  readonly address = resource({
    params: (_, selected = this.selected()) =>
      selected?.kind === 'bitcoinAddress' ? selected.address : undefined,
    loader: ({ params, abortSignal }) =>
      this.auth.guard(addressDetail(params, '', abortSignal), abortSignal),
  })

  /** Kept while a card reached from the mempool's is open, so going back shows it at once. */
  readonly mempool = resource({
    params: () =>
      this.trail().some(({ kind }) => kind === 'mempool') || undefined,
    loader: ({ abortSignal }) =>
      this.auth.guard(mempoolDetail('', abortSignal), abortSignal),
  })

  /** Undefined while loading, null for a transaction the node does not have. */
  private readonly place = computed(() => {
    if (this.tx.status() === 'loading' || isAwaitingRetry(this.tx))
      return undefined
    const tx = this.tx.hasValue() ? this.tx.value() : null
    return tx && (tx.height ?? 'mempool')
  })

  /** Undefined while loading. Equal by content, so a reload that finds nothing new leaves the camera alone. */
  private readonly heights = computed(
    () => {
      if (this.address.status() === 'loading' || isAwaitingRetry(this.address))
        return undefined
      return (this.address.hasValue() && this.address.value()?.heights) || []
    },
    { equal: (a, b) => a?.length === b?.length && String(a) === String(b) },
  )

  /**
   * Where the scene shows it: a transaction stands in its block or in the mempool, a Bitcoin
   * address in all of its blocks. Undefined while that is still loading, null when it is nowhere.
   */
  readonly pick = computed<Pick | null | undefined>(() => {
    const selected = this.selected()
    if (selected?.kind === 'bitcoinAddress') {
      const heights = this.heights()
      return heights && (heights.length ? { kind: 'blocks', heights } : null)
    }
    if (selected?.kind !== 'tx') return selected
    const place = this.place()
    return typeof place === 'number'
      ? { kind: 'block', height: place }
      : place && { kind: 'mempool' }
  })

  protected readonly retries = [
    retryRefused(this.tx),
    retryRefused(this.address),
    retryRefused(this.mempool),
  ]

  protected readonly refresh = effect(() => {
    if (this.store.blocks()[0])
      untracked(() => {
        refresh(this.tx)
        refresh(this.address)
      })
  })

  private readonly tip = computed(() => this.store.blocks()[0]?.hash)
  /** The tip when the open transaction was last asked for. */
  private askedAt?: string

  protected readonly txRefresh = [
    effect(() => {
      if (this.tx.isLoading()) this.askedAt = untracked(this.tip)
    }),
    // A block that arrived during the read may hold it.
    effect(() => {
      if (this.tx.hasValue() && this.tx.value()?.height === null)
        untracked(() => this.askedAt !== this.tip() && refresh(this.tx))
    }),
    // A read that failed is tried again with the next sample, a minute away at most.
    effect(() => {
      this.store.history()
      untracked(() => this.tx.status() === 'error' && refresh(this.tx))
    }),
  ]

  private readonly txMissing = computed(
    () => this.tx.hasValue() && this.tx.value() === null,
  )

  /** Kept through refusals, so that each opening gets one round of looks. */
  private readonly retryTxid = linkedSignal<
    string | undefined,
    string | undefined
  >({
    source: this.txid,
    computation: (txid, previous) =>
      previous?.value === txid || this.txMissing() ? txid : undefined,
  })

  /** One just sent may still be on its way to the node. */
  protected readonly lookAgain = effect(onCleanup => {
    if (!this.retryTxid()) return
    const looks = interval(LOOK_AGAIN_MS)
      .pipe(take(LOOKS))
      .subscribe(() => this.txMissing() && refresh(this.tx))
    onCleanup(() => looks.unsubscribe())
  })

  /** Keeps the page's address on the open card, for a reload or a login to come back to. */
  protected readonly link = effect(() => {
    void this.router.navigate(toLink(this.selected()), {
      queryParamsHandling: 'preserve',
      replaceUrl: true,
    })
  })

  constructor() {
    this.select(fromLink(inject(ActivatedRoute).snapshot.url))
  }

  select(next: Selected | null) {
    this.trail.set(next ? [next] : [])
  }

  /** Opens what a click in the scene chose: a thing opens over the card of the sector it was found in. */
  choose(next: Selected | null) {
    const trail = this.trail()
    const sector = trail.map(isSector).lastIndexOf(true)
    if (!next || isSector(next) || sector < 0) this.select(next)
    else this.trail.set([...trail.slice(0, sector + 1), next])
  }

  /** Opens a card from inside another, which `back` returns to. */
  follow(next: Selected) {
    this.trail.update(trail =>
      JSON.stringify(trail.at(-1)) === JSON.stringify(next)
        ? trail
        : [...trail, next].slice(-TRAIL),
    )
  }

  /** Opens a card in place of the one that is open, keeping where that was reached from. */
  replace(next: Selected) {
    this.trail.update(trail => [...trail.slice(0, -1), next])
  }

  back() {
    this.trail.update(trail => trail.slice(0, -1))
  }
}
