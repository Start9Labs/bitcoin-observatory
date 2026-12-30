import {
  computed,
  DestroyRef,
  DOCUMENT,
  effect,
  inject,
  resource,
  Service,
  signal,
  untracked,
} from '@angular/core'
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop'
import { Title } from '@angular/platform-browser'
import { txDetail } from '@bitcoin-ui/scene/feed'
import { WA_LOCAL_STORAGE, WA_WINDOW } from '@ng-web-apis/common'
import {
  catchError,
  EMPTY,
  filter,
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
import { minedSound } from '../utils/sounds'
import { AuthService } from './auth.service'
import { FeedService } from './feed.service'
import { afterRead, rings, type Watch } from './watches'

/** Each has a key of its own, so that two tabs never overwrite each other's changes. */
const PREFIX = 'bitcoin-ui/watching/'

const parse = (stored?: string | null): Watch | null =>
  JSON.parse(stored || 'null')

/** Null where the browser has Web Audio turned off. */
function player() {
  try {
    return new AudioContext()
  } catch {
    return null
  }
}

/** The transactions the user asked to be told about, kept in this browser until they are removed. */
@Service({ autoProvided: false })
export class WatchingService {
  private readonly auth = inject(AuthService)
  private readonly title = inject(Title)
  private readonly storage = inject(WA_LOCAL_STORAGE)
  private readonly document = inject(DOCUMENT)
  private readonly store = inject(FeedService)

  private readonly watches = signal(this.load())
  /** The hashes of the blocks that have rung, or were stored as mined before the page opened. */
  private readonly rung = new Set<string>()

  /** One for the life of the page: Safari plays only through one that a click has started. */
  private readonly audio = player()
  private sound = Subscription.EMPTY

  /** Tells of additions and removals alone, since a change here cancels the read under way. */
  private readonly added = computed(
    () => this.watches().map(({ since }) => since),
    { equal: (a, b) => String(a) === String(b) },
  )

  private readonly tip = computed(() => this.store.blocks()[0]?.hash)
  /** The tip when each was last asked for. */
  private readonly readAt = new Map<number, string>()

  /** Reads each once a block, one after another, so that a refusal costs only what is left to read. */
  private readonly reading = resource({
    params: () => {
      const tip = this.tip()
      return tip && this.store.txindexStatus() === 'ready'
        ? { tip, added: this.added() }
        : undefined
    },
    loader: async ({ params: { tip, added }, abortSignal }) => {
      let failure: unknown
      for (const since of added) {
        const watch = this.watches().find(watch => watch.since === since)
        if (!watch || watch.block || this.readAt.get(since) === tip) continue
        try {
          const tx = await this.auth.guard(
            txDetail(watch.txid, '', abortSignal),
            abortSignal,
          )
          this.readAt.set(since, tip)
          // Another tab may have removed it during the read.
          const stored = parse(this.storage?.getItem(PREFIX + watch.txid))
          if (stored?.since === since) this.save(afterRead(stored, tx))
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
    // A read that failed is tried again with the next sample, a minute away at most.
    effect(() => {
      this.store.history()
      untracked(
        () => this.reading.status() === 'error' && refresh(this.reading),
      )
    }),
    effect(onCleanup => {
      if (!this.mined()) return
      const title = this.title.getTitle()
      this.title.setTitle(`Mined – ${title}`)
      onCleanup(() => this.title.setTitle(title))
    }),
  ]

  /** Another tab's changes ring here too, since the browser may be blocking sound in that one. */
  protected readonly otherTabs = fromEvent<StorageEvent>(
    inject(WA_WINDOW),
    'storage',
  )
    .pipe(
      filter(({ key }) => !key || key.startsWith(PREFIX)),
      takeUntilDestroyed(),
    )
    .subscribe(() => this.sync())

  readonly list = this.watches.asReadonly()
  readonly mined = computed(
    () => this.watches().filter(({ block }) => block).length,
  )

  readonly audible = !!this.audio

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

  constructor() {
    rings([], this.watches(), this.rung)
    inject(DestroyRef).onDestroy(() => {
      this.sound.unsubscribe()
      void this.audio?.close()
    })
  }

  find(txid: string) {
    return this.watches().find(watch => watch.txid === txid)
  }

  /** Plays the sound, so that the user knows what to listen for. */
  add(txid: string) {
    this.save({ txid, since: Date.now(), block: null, missing: false })
    this.play()
  }

  remove(txid: string) {
    this.storage?.removeItem(PREFIX + txid)
    this.sync()
    if (!this.watches().length) this.sound.unsubscribe()
  }

  private load() {
    return Object.keys(this.storage ?? {})
      .filter(key => key.startsWith(PREFIX))
      .map(key => parse(this.storage?.getItem(key)))
      .filter(watch => !!watch)
      .sort((a, b) => a.since - b.since)
  }

  private save(watch: Watch) {
    this.storage?.setItem(PREFIX + watch.txid, JSON.stringify(watch))
    this.sync()
  }

  private sync() {
    const before = this.watches()
    this.watches.set(this.load())
    if (rings(before, this.watches(), this.rung) && this.allowed()) this.play()
  }

  private play() {
    const { audio } = this
    if (!audio) return
    this.sound.unsubscribe()
    void audio.resume()
    const out = new GainNode(audio)
    out.connect(audio.destination)
    this.sound = timer(minedSound(audio, out) * 1000)
      .pipe(
        finalize(() => {
          out.disconnect()
          void audio.suspend()
        }),
      )
      .subscribe()
  }
}
