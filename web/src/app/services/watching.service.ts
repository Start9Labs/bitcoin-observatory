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

/** When each transaction was added, by its id. Only the user's own clicks write here. */
const ADDED = 'bitcoin-ui/watching/'
/** What the last lookup found, by the watch's id. Written late, it cannot bring back a removed watch. */
const FOUND = 'bitcoin-ui/found/'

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
  private readonly added = computed(() => this.watches().map(({ id }) => id), {
    equal: (a, b) => String(a) === String(b),
  })

  private readonly tip = computed(() => this.store.blocks()[0]?.hash)
  /** The tip when each was last asked for. */
  private readonly readAt = new Map<string, string>()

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
      for (const id of added) {
        const watch = this.watches().find(watch => watch.id === id)
        if (!watch || watch.block || this.readAt.get(id) === tip) continue
        try {
          const tx = await this.auth.guard(
            txDetail(watch.txid, '', abortSignal),
            abortSignal,
          )
          this.readAt.set(id, tip)
          // Another tab may have found it mined during the read.
          this.sync()
          const current = this.watches().find(watch => watch.id === id)
          if (!current) continue
          const { block, missing } = afterRead(current, tx)
          this.storage?.setItem(FOUND + id, JSON.stringify({ block, missing }))
          this.sync()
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
      filter(
        ({ key }) => !key || key.startsWith(ADDED) || key.startsWith(FOUND),
      ),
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
    this.forget()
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
    this.storage?.setItem(ADDED + txid, String(Date.now()))
    this.sync()
    this.play()
  }

  remove(txid: string) {
    this.storage?.removeItem(ADDED + txid)
    this.sync()
    this.forget()
    if (!this.watches().length) this.sound.unsubscribe()
  }

  private keys(prefix: string) {
    return Object.keys(this.storage ?? {})
      .filter(key => key.startsWith(prefix))
      .map(key => key.slice(prefix.length))
  }

  private load(): readonly Watch[] {
    return this.keys(ADDED)
      .map(txid => {
        const since = Number(this.storage?.getItem(ADDED + txid))
        const id = `${txid}/${since}`
        const found = this.storage?.getItem(FOUND + id)
        return {
          id,
          txid,
          since,
          ...(found ? JSON.parse(found) : { block: null, missing: false }),
        }
      })
      .sort((a, b) => a.since - b.since)
  }

  /** Clears what was found for watches that are gone. */
  private forget() {
    for (const id of this.keys(FOUND))
      if (!this.watches().some(watch => watch.id === id))
        this.storage?.removeItem(FOUND + id)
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
