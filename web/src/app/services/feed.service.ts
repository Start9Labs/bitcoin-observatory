import {
  computed,
  DestroyRef,
  inject,
  InjectionToken,
  Service,
} from '@angular/core'
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop'
import {
  EPOCH_BLOCKS,
  HALVING_BLOCKS,
  type Snapshot,
} from '@bitcoin-ui/scene/api'
import { connectFeed } from '@bitcoin-ui/scene/feed'
import { interval, map, Observable, startWith } from 'rxjs'

import { AuthService } from './auth.service'

/** Unix seconds, ticking. */
export const NOW = new InjectionToken('NOW', {
  factory: () =>
    toSignal(
      interval(1000).pipe(
        startWith(0),
        map(() => Math.floor(Date.now() / 1000)),
      ),
      { requireSync: true },
    ),
})

/** Provided by the dashboard page, so one feed lives from login to logout. */
@Service({ autoProvided: false })
export class FeedService {
  private readonly auth = inject(AuthService)
  private readonly now = inject(NOW)

  readonly feed = connectFeed()

  readonly state = toSignal(
    new Observable<Snapshot>(subscriber =>
      this.feed.onState(state => subscriber.next(state)),
    ).pipe(takeUntilDestroyed()),
  )

  private readonly connected = toSignal(
    new Observable<boolean>(subscriber =>
      this.feed.onConnection(connected => subscriber.next(connected)),
    ).pipe(takeUntilDestroyed()),
    { initialValue: false },
  )

  readonly node = computed(() => this.state()?.node)
  readonly chain = computed(() => this.state()?.chain)
  readonly mempool = computed(() => this.state()?.mempool)
  readonly network = computed(() => this.state()?.network)
  readonly traffic = computed(() => this.state()?.traffic)
  readonly peers = computed(() => this.state()?.peers ?? [])
  readonly blocks = computed(() => this.state()?.blocks ?? [])
  readonly indexer = computed(() => this.state()?.indexer)
  readonly history = computed(() => this.state()?.history)

  readonly txindexStatus = computed((chain = this.chain()) => {
    if (!chain) return 'unknown'
    const index = chain.indexes.find(({ name }) => name === 'txindex')
    if (!index) return 'missing'
    // While a loaded snapshot's history is validated, the index skips new blocks and still counts as synced.
    return index.synced && !chain.backgroundValidation ? 'ready' : 'building'
  })

  readonly answering = computed(() => this.state()?.status === 'ok')

  /** The heights the chain cache has reached and is headed for, as counts of blocks. */
  private readonly cached = computed(
    () => (this.state()?.chainCache.height ?? -1) + 1,
  )
  private readonly target = computed(
    (chain = this.chain()) =>
      // The cache follows the blocks validated so far, not a loaded snapshot's tip.
      (chain?.backgroundValidation?.blocks ?? chain?.blocks ?? -1) + 1,
  )

  /** The one-time read of the chain's history from the node; null once it is done. */
  readonly backfill = computed(() =>
    !this.chain() || this.state()?.chainCache.complete !== false
      ? null
      : {
          read: this.cached(),
          total: this.target(),
          growing:
            this.chain()!.initialBlockDownload ||
            !!this.chain()!.backgroundValidation,
        },
  )

  /** The node's own sync, once that alone keeps the chain from being whole; null when it is done. */
  readonly verifying = computed((chain = this.chain()) => {
    if (!chain || this.backfill()) return null
    // With a loaded snapshot, the chain cache follows the validation of its history.
    if (chain.backgroundValidation)
      return {
        label: 'Validating history',
        read: chain.backgroundValidation.blocks,
        total: chain.backgroundValidation.snapshotHeight,
      }
    return chain.initialBlockDownload
      ? {
          label: 'Verifying the chain',
          read: chain.verificationProgress,
          total: 1,
        }
      : null
  })

  /** While syncing, the age of the tip; otherwise the time since the last block arrived. */
  readonly sinceBlock = computed(
    (chain = this.chain(), block = this.blocks()[0]) =>
      chain
        ? this.now() -
          (!chain.initialBlockDownload && block?.receivedAtMs
            ? block.receivedAtMs / 1000
            : chain.time)
        : null,
  )

  readonly link = computed(() => {
    const state = this.state()
    if (!state) return 'connecting'
    if (state.status !== 'ok') return state.status
    return this.connected() ? 'ok' : 'lost'
  })

  /** What `/api/era` still waits for, in blocks; null for an era it can answer or that has not begun. */
  eraWait(era: number) {
    const first = era * HALVING_BLOCKS
    // An era is counted to the end of its last difficulty epoch.
    const end =
      Math.ceil((first + HALVING_BLOCKS) / EPOCH_BLOCKS) * EPOCH_BLOCKS
    if (
      first > (this.chain()?.blocks ?? -1) ||
      this.cached() >= (this.backfill() ? end : first + 1)
    )
      return null
    return {
      read: Math.max(0, this.cached() - first),
      total: Math.max(1, Math.min(end, this.target()) - first),
    }
  }

  constructor() {
    this.feed.onUnauthorized(() => this.auth.expire())
    inject(DestroyRef).onDestroy(() => this.feed.close())
  }
}
