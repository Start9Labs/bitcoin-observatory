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
import { afterRead, isMined, rings, type Watch } from './watches'

const KEY = 'bitcoin-ui/watching'

const parse = (stored?: string | null): readonly Watch[] =>
  JSON.parse(stored || '[]')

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

  private readonly watches = signal(parse(this.storage?.getItem(KEY)))

  /** One for the life of the page: Safari plays only through one that a click has started. */
  private readonly audio = player()
  private sound = Subscription.EMPTY

  /** The mined ones stay in, since a change here cancels the read under way. */
  private readonly txids = computed(
    () => this.watches().map(({ txid }) => txid),
    { equal: (a, b) => String(a) === String(b) },
  )

  private readonly tip = computed(() => this.store.blocks()[0]?.hash)
  /** The tip when each was last asked for. */
  private readonly readAt = new Map<string, string>()

  /** Reads each once a block, one after another, so that a refusal costs only what is left to read. */
  private readonly reading = resource({
    params: () => {
      const tip = this.tip()
      return tip && this.store.txindexStatus() === 'ready'
        ? { tip, txids: this.txids() }
        : undefined
    },
    loader: async ({ params: { tip, txids }, abortSignal }) => {
      let failure: unknown
      for (const txid of txids) {
        const watch = this.find(txid)
        if (!watch || isMined(watch) || this.readAt.get(txid) === tip) continue
        try {
          const tx = await this.auth.guard(
            txDetail(txid, '', abortSignal),
            abortSignal,
          )
          this.readAt.set(txid, tip)
          this.save(
            this.watches().map(watch =>
              watch.txid === txid ? afterRead(watch, tx) : watch,
            ),
          )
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
      filter(({ key }) => key === KEY),
      takeUntilDestroyed(),
    )
    .subscribe(({ newValue }) => this.set(parse(newValue)))

  readonly list = this.watches.asReadonly()
  readonly mined = computed(() => this.watches().filter(isMined).length)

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
    this.readAt.delete(txid)
    this.save([...this.watches(), { txid, height: null, missing: false }])
    this.play()
  }

  remove(txid: string) {
    this.save(this.watches().filter(watch => watch.txid !== txid))
    if (!this.watches().length) this.sound.unsubscribe()
  }

  private save(watches: readonly Watch[]) {
    this.storage?.setItem(KEY, JSON.stringify(watches))
    this.set(watches)
  }

  private set(watches: readonly Watch[]) {
    const ring = rings(this.watches(), watches)
    this.watches.set(watches)
    if (ring && this.allowed()) this.play()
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
