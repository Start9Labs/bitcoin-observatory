import {
  computed,
  DestroyRef,
  DOCUMENT,
  effect,
  inject,
  linkedSignal,
  resource,
  Service,
  signal,
  untracked,
} from '@angular/core'
import { toSignal } from '@angular/core/rxjs-interop'
import { Title } from '@angular/platform-browser'
import type { TxDetail } from '@bitcoin-ui/scene/api'
import { txDetail } from '@bitcoin-ui/scene/feed'
import { WA_LOCAL_STORAGE } from '@ng-web-apis/common'
import {
  catchError,
  EMPTY,
  finalize,
  from,
  fromEvent,
  map,
  merge,
  of,
  Subscription,
  switchMap,
  take,
  tap,
  timer,
} from 'rxjs'

import { canRetry, refresh, retryRefused } from '../utils/refusal'
import { minedSound, readySound } from '../utils/sounds'
import { AuthService } from './auth.service'
import { FeedService } from './feed.service'
import { SelectionService } from './selection.service'

const MUTED = 'bitcoin-ui/muted'

type Sound = typeof minedSound

/** Null where the browser has Web Audio turned off. */
function player() {
  try {
    return new AudioContext()
  } catch {
    return null
  }
}

/** Tells that an open transaction has been mined: once by a sound, and in the tab's title until it is closed. */
@Service({ autoProvided: false })
export class MinedService {
  private readonly auth = inject(AuthService)
  private readonly title = inject(Title)
  private readonly storage = inject(WA_LOCAL_STORAGE)
  private readonly document = inject(DOCUMENT)
  private readonly store = inject(FeedService)
  private readonly selection = inject(SelectionService)

  /** The open transactions seen in the mempool, and whether each has been mined since. */
  private readonly watched = linkedSignal<
    readonly string[],
    ReadonlyMap<string, boolean>
  >({
    source: this.selection.txids,
    computation: (txids, previous) =>
      new Map(
        [...(previous?.value ?? [])].filter(([txid]) => txids.includes(txid)),
      ),
  })

  /** One for the life of the page: Safari plays only through one that a click has started. */
  private readonly audio = player()
  private sound = Subscription.EMPTY
  private playing: Sound | null = null

  /** Those not mined yet behind the open card, whose own transaction `SelectionService` reads again. */
  private readonly behind = computed(
    (selected = this.selection.selected()) =>
      [...this.watched()]
        .filter(
          ([txid, mined]) =>
            !mined && !(selected?.kind === 'tx' && selected.txid === txid),
        )
        .map(([txid]) => txid),
    { equal: (a, b) => String(a) === String(b) },
  )

  private readonly tip = computed(() => this.store.blocks()[0]?.hash)
  /** The tip when the open transaction was last asked for, and when each was last read. */
  private askedAt?: string
  private readonly readAt = new Map<string, string | undefined>()

  /** Reads each once a block, one after another, so that a refusal costs only what is left to read. */
  private readonly reading = resource({
    params: () => {
      const tip = this.tip()
      return tip ? { tip, txids: this.behind() } : undefined
    },
    loader: async ({ params: { tip, txids }, abortSignal }) => {
      let failure: unknown
      for (const txid of txids) {
        if (this.readAt.get(txid) === tip) continue
        try {
          const tx = await this.auth.guard(
            txDetail(txid, '', abortSignal),
            abortSignal,
          )
          this.readAt.set(txid, tip)
          if (tx) this.check(tx)
        } catch (error) {
          if (abortSignal.aborted || canRetry(error)) throw error
          failure = error
        }
      }
      if (failure) throw failure
      return tip
    },
  })

  protected readonly retry = retryRefused(this.reading)

  protected readonly effects = [
    effect(() => {
      if (this.selection.tx.isLoading()) this.askedAt = untracked(this.tip)
    }),
    effect(() => {
      const tx = this.selection.tx.hasValue() ? this.selection.tx.value() : null
      if (tx && this.indexed())
        untracked(() => {
          this.readAt.set(tx.txid, this.askedAt)
          this.check(tx)
          // A block that arrived meanwhile may hold it.
          if (tx.height === null && this.askedAt !== this.tip())
            refresh(this.selection.tx)
        })
    }),
    // A read that failed is tried again with the next sample, a minute away at most.
    effect(() => {
      this.store.history()
      untracked(() => {
        for (const read of [this.selection.tx, this.reading])
          if (read.status() === 'error') refresh(read)
      })
    }),
    effect(onCleanup => {
      if (![...this.watched().values()].includes(true)) return
      const title = this.title.getTitle()
      this.title.setTitle(`Mined – ${title}`)
      onCleanup(() => this.title.setTitle(title))
    }),
  ]

  /** Without its transaction index, a node cannot find a transaction once it is mined. */
  private readonly indexed = computed(() =>
    this.store
      .chain()
      ?.indexes.some(({ name, synced }) => name === 'txindex' && synced),
  )

  readonly audible = !!this.audio

  readonly muted = signal(this.storage?.getItem(MUTED) === 'true')

  /** Browsers keep a page silent until the first click or key press on it, unless told otherwise for the site. */
  readonly allowed = toSignal(
    merge(
      of(null),
      fromEvent(this.document, 'click', { capture: true }),
      fromEvent(this.document, 'keyup', { capture: true }),
    ).pipe(
      switchMap(() =>
        this.audio
          ? from(this.audio.resume()).pipe(catchError(() => EMPTY))
          : EMPTY,
      ),
      take(1),
      tap(() => this.sound.closed && void this.audio?.suspend()),
      map(() => true),
    ),
    { initialValue: false },
  )

  readonly silent = computed(() => this.muted() || !this.allowed())

  constructor() {
    inject(DestroyRef).onDestroy(() => {
      this.sound.unsubscribe()
      void this.audio?.close()
    })
  }

  toggle() {
    this.muted.set(!this.silent())
    this.storage?.setItem(MUTED, String(this.muted()))
    if (this.muted()) this.sound.unsubscribe()
    else this.play(readySound)
  }

  private play(sound: Sound) {
    const { audio } = this
    if (!audio || this.playing === sound) return
    this.sound.unsubscribe()
    this.playing = sound
    void audio.resume()
    const out = new GainNode(audio)
    out.connect(audio.destination)
    this.sound = timer(sound(audio, out) * 1000)
      .pipe(
        finalize(() => {
          this.playing = null
          out.disconnect()
          void audio.suspend()
        }),
      )
      .subscribe()
  }

  private check({ txid, height }: TxDetail) {
    // A read can outlast the card it was for.
    if (!this.selection.txids().includes(txid)) return
    const mined = height !== null
    const before = this.watched().get(txid)
    if (before === mined || (mined && before === undefined)) return
    this.watched.update(watched => new Map(watched).set(txid, mined))
    if (mined && !this.silent()) this.play(minedSound)
  }
}
