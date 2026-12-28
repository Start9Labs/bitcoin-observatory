import {
  ADDRS_HEADER_BYTES,
  ADDR_RECORD_BYTES,
  CHUNK_HEADER_BYTES,
  type AddrDetail,
  type AddressDetail,
  type BlockDetail,
  type Epochs,
  type EraDetail,
  type MempoolDetail,
  type Network,
  type NetworkDetail,
  type PeerDetail,
  type SearchResponse,
  type Session,
  type Snapshot,
  type StreamEvents,
  type TxDetail,
} from './api'

/** A request the server refused: its sentence where it gave one, the status, also as `cause`, and the seconds it asked for in `Retry-After`. */
export class Refusal extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfter: number | null,
  ) {
    super(message, { cause: status })
  }
}

async function refusal(res: Response, what: string) {
  const wait = Number(res.headers.get('retry-after'))
  return new Refusal(
    (await res.json().catch(() => null))?.error ?? `${what}: ${res.status}`,
    res.status,
    Number.isFinite(wait) && wait > 0 ? wait : null,
  )
}

async function detail<T>(path: string, base: string, signal?: AbortSignal): Promise<T | null> {
  const res = await fetch(`${base}/api/${path}`, { signal })
  if (res.status === 404) return null
  if (!res.ok) throw await refusal(res, path)
  return res.json()
}

/** Each is null for a thing the node does not have, and throws a `Refusal` when the server cannot or will not answer. */
export const blockDetail = (height: number, base = '', signal?: AbortSignal) =>
  detail<BlockDetail>(`block/${height}`, base, signal)
export const txDetail = (txid: string, base = '', signal?: AbortSignal) =>
  detail<TxDetail>(`tx/${txid}`, base, signal)
export const peerDetail = (id: number, base = '', signal?: AbortSignal) =>
  detail<PeerDetail>(`peer/${id}`, base, signal)
export const mempoolDetail = (base = '', signal?: AbortSignal) =>
  detail<MempoolDetail>('mempool', base, signal)
export const eraDetail = (era: number, base = '', signal?: AbortSignal) =>
  detail<EraDetail>(`era/${era}`, base, signal)
export const networkDetail = (network: Network, base = '', signal?: AbortSignal) =>
  detail<NetworkDetail>(`network/${network}`, base, signal)
export const addressDetail = (address: string, base = '', signal?: AbortSignal) =>
  detail<AddressDetail>(`address/${encodeURIComponent(address)}`, base, signal)

export async function session(base = ''): Promise<Session> {
  const res = await fetch(`${base}/api/session`)
  if (!res.ok) throw new Error(`session: ${res.status}`)
  return res.json()
}

/** `ok`, `wrong` for a refused password, or `throttled` after too many attempts. */
export async function login(password: string, base = ''): Promise<'ok' | 'wrong' | 'throttled'> {
  const res = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password }),
  })
  if (res.ok) return 'ok'
  if (res.status === 401) return 'wrong'
  if (res.status === 429) return 'throttled'
  throw new Error(`login: ${res.status}`)
}

export async function logout(base = ''): Promise<void> {
  await fetch(`${base}/api/logout`, { method: 'POST' })
}

export async function search(query: string, base = '', signal?: AbortSignal): Promise<SearchResponse> {
  const res = await fetch(`${base}/api/search?q=${encodeURIComponent(query)}`, { signal })
  if (!res.ok) throw await refusal(res, 'search')
  return res.json()
}

/** `addrs.bin`, unpacked into one array per field. */
export interface AddrsData {
  version: number
  count: number
  /** Index into `NETWORKS`. */
  network: Uint8Array
  port: Uint16Array
  lastSeen: Uint32Array
  /** 16 bytes per record. */
  addr: Uint8Array
}

/** One chain chunk file. */
export interface ChainChunk {
  start: number
  count: number
  time: Uint32Array
  txCount: Uint16Array
}

type Listener<K extends keyof StreamEvents> = (data: StreamEvents[K]) => void

export interface Feed {
  /** The latest state, with every stream event applied; null until the first snapshot lands. */
  readonly state: Snapshot | null
  on<K extends keyof StreamEvents>(event: K, listener: Listener<K>): () => void
  /** Runs once with the current state if there is one, then after every change to it. */
  onState(listener: (state: Snapshot) => void): () => void
  /** Runs with whether the stream is open, now and on every change. */
  onConnection(listener: (connected: boolean) => void): () => void
  /** Runs once the server refuses the session; the feed then stops, and a new one is needed after login. */
  onUnauthorized(listener: () => void): () => void
  addrs(): Promise<AddrsData>
  addr(index: number): Promise<AddrDetail>
  /** Null for a chunk the server does not have yet. */
  chainChunk(n: number): Promise<ChainChunk | null>
  epochs(): Promise<Epochs>
  close(): void
}

const EVENTS: (keyof StreamEvents)[] = [
  'status',
  'indexer',
  'node',
  'chain',
  'mempool',
  'network',
  'traffic',
  'peers',
  'block',
  'sample',
  'addrs',
  'chainCache',
]

const HISTORY_SAMPLES = 1440
const RECENT_BLOCKS = 24

function apply<K extends keyof StreamEvents>(
  state: Snapshot,
  event: K,
  data: StreamEvents[K],
): Snapshot {
  switch (event) {
    case 'status':
      return { ...state, ...(data as StreamEvents['status']) }
    case 'block': {
      const { block } = data as StreamEvents['block']
      return {
        ...state,
        blocks: [block, ...state.blocks.filter((b) => b.height < block.height)].slice(
          0,
          RECENT_BLOCKS,
        ),
      }
    }
    case 'sample': {
      const sample = data as StreamEvents['sample']
      const history = { ...state.history }
      for (const key of Object.keys(sample) as (keyof typeof sample)[])
        history[key] = [...history[key], sample[key]].slice(-HISTORY_SAMPLES)
      return { ...state, history }
    }
    default:
      return { ...state, [event]: data }
  }
}

/** Connects to a server at `base`, the URL prefix before `/api`. */
export function connectFeed(base = ''): Feed {
  let state: Snapshot | null = null
  let closed = false
  const listeners = new Map<keyof StreamEvents, Set<Listener<any>>>()
  const stateListeners = new Set<(state: Snapshot) => void>()

  const setState = (next: Snapshot) => {
    state = next
    for (const listener of stateListeners) listener(next)
  }

  const unauthorizedListeners = new Set<() => void>()
  let stop = () => {}
  const unauthorized = () => {
    if (closed) return
    stop()
    for (const listener of unauthorizedListeners) listener()
  }

  let loadedAt = 0
  const loadSnapshot = async () => {
    const res = await fetch(`${base}/api/snapshot`)
    if (res.status === 401) return unauthorized()
    if (!res.ok) throw new Error(`snapshot: ${res.status}`)
    loadedAt = Date.now()
    if (!closed) setState(await res.json())
  }

  const retrySnapshot = () => {
    if (closed) return
    loadSnapshot().catch(() => setTimeout(retrySnapshot, 3000))
  }
  retrySnapshot()

  let source: EventSource
  let connected = false
  const connectionListeners = new Set<(connected: boolean) => void>()
  const setConnected = (next: boolean) => {
    if (connected === next) return
    connected = next
    for (const listener of connectionListeners) listener(next)
  }
  let dropped = false
  let retryMs = 3000
  const open = () => {
    const stream = new EventSource(`${base}/api/stream`)
    source = stream
    stream.onopen = () => {
      if (dropped) retrySnapshot()
      dropped = false
      retryMs = 3000
      setConnected(true)
    }
    stream.onerror = () => {
      dropped = true
      setConnected(false)
      // EventSource conceals the HTTP status when it closes permanently.
      if (stream.readyState === EventSource.CLOSED && !closed) {
        void session(base).then(
          ({ authenticated }) => {
            if (source === stream && !authenticated) unauthorized()
          },
          () => {},
        )
        setTimeout(() => closed || open(), retryMs)
        retryMs = Math.min(60_000, retryMs * 2)
      }
    }
    for (const event of EVENTS)
      stream.addEventListener(event, (e) => {
        const data = JSON.parse((e as MessageEvent).data)
        if (state) setState(apply(state, event, data))
        for (const listener of listeners.get(event) ?? []) listener(data)
        // No `block` events arrive during initial sync, so `blocks` is reloaded instead.
        if (event === 'chain' && data.initialBlockDownload && Date.now() - loadedAt > 30_000)
          retrySnapshot()
      })
  }
  open()
  stop = () => {
    closed = true
    setConnected(false)
    source.close()
  }

  const binary = async (path: string) => {
    const res = await fetch(`${base}${path}`)
    if (res.status === 404) return null
    if (!res.ok) throw new Error(`${path}: ${res.status}`)
    return res.arrayBuffer()
  }

  return {
    get state() {
      return state
    },
    on(event, listener) {
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event)!.add(listener)
      return () => listeners.get(event)!.delete(listener)
    },
    onState(listener) {
      stateListeners.add(listener)
      if (state) listener(state)
      return () => stateListeners.delete(listener)
    },
    onConnection(listener) {
      connectionListeners.add(listener)
      listener(connected)
      return () => connectionListeners.delete(listener)
    },
    onUnauthorized(listener) {
      unauthorizedListeners.add(listener)
      return () => unauthorizedListeners.delete(listener)
    },
    async addrs() {
      const buf = await binary('/api/addrs.bin')
      if (!buf) throw new Error('addrs.bin: 404')
      const view = new DataView(buf)
      const count = view.getUint32(8, true)
      const data: AddrsData = {
        version: view.getUint32(12, true),
        count,
        network: new Uint8Array(count),
        port: new Uint16Array(count),
        lastSeen: new Uint32Array(count),
        addr: new Uint8Array(count * 16),
      }
      const bytes = new Uint8Array(buf)
      for (let i = 0; i < count; i++) {
        const o = ADDRS_HEADER_BYTES + i * ADDR_RECORD_BYTES
        data.network[i] = bytes[o]
        data.port[i] = view.getUint16(o + 2, true)
        data.lastSeen[i] = view.getUint32(o + 4, true)
        data.addr.set(bytes.subarray(o + 8, o + 24), i * 16)
      }
      return data
    },
    async addr(index) {
      const res = await fetch(`${base}/api/addr/${index}`)
      if (!res.ok) throw await refusal(res, `addr ${index}`)
      return res.json()
    },
    async chainChunk(n) {
      const buf = await binary(`/api/chain/${n}.bin`)
      if (!buf) return null
      const view = new DataView(buf)
      const count = view.getUint32(12, true)
      return {
        start: view.getUint32(8, true),
        count,
        time: new Uint32Array(buf.slice(CHUNK_HEADER_BYTES, CHUNK_HEADER_BYTES + count * 4)),
        txCount: new Uint16Array(
          buf.slice(CHUNK_HEADER_BYTES + count * 4, CHUNK_HEADER_BYTES + count * 6),
        ),
      }
    },
    async epochs() {
      const res = await fetch(`${base}/api/epochs`)
      if (!res.ok) throw new Error(`epochs: ${res.status}`)
      return res.json()
    },
    close: () => stop(),
  }
}
