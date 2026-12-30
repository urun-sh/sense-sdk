/** Transport layer: one standing bidirectional event wire per session.
 *
 * Every transport carries the SAME OpenAI JSON events (media rides the event
 * channel as `input_audio_buffer.append` / `conversation.item.create`), so the
 * session loop is transport-agnostic:
 *
 * - `quic`   — WebTransport: POST /v1/realtime/calls?transport=quic →
 *              {callId, url, token, certHashes}, then a WT session with a
 *              msgpack hello control stream and an NDJSON events stream.
 *              Native `globalThis.WebTransport` (browsers; Node only if the
 *              global exists).
 * - `webrtc` — RTCPeerConnection: POST the SDP offer, events on the
 *              `oai-events` data channel (byte-for-byte the WS protocol).
 *              Browsers only; Node falls through to WS.
 * - `ws`     — the original websocket wire (Node `ws`, auth via header).
 *
 * `auto` tries QUIC (short dial: UDP may be blocked) → WebRTC → WS.
 */
import { encode as msgpackEncode, decode as msgpackDecode } from '@msgpack/msgpack'
import { errMessage, OutOfCreditsError } from './errors.ts'

export type Transport = 'auto' | 'quic' | 'webrtc' | 'ws'

export const TRANSPORT_DIAL_TIMEOUT_MS: Record<'quic' | 'webrtc', number> = {
  quic: 15_000, // the calls POST + the WT handshake + hello-ack (3–6.6 s
  // direct at prod lax 2026-11-18, 17 s under load on a hub that holds a
  // queued POST). A 202 session.queued restarts the budget (postCall): queued
  // is progress, not a hang. Still bounded: a UDP-blocked network fails
  // here, never hangs.
  webrtc: 30_000, // the calls POST + ICE gather + DTLS + datachannel open
  // (10 s expired with the channel milliseconds away); a 202 session.queued
  // restarts it like the quic budget.
}

/** Largest single inbound websocket message accepted (server events are small JSON). */
export const MAX_INBOUND_MESSAGE_BYTES = 4 * 1024 * 1024
/** Largest partial (newline-less) line buffered from a stream. */
export const MAX_LINE_BYTES = 256 * 1024

/** UTF-8 byte length of a string, computed only when it could matter
 * (`length` counts UTF-16 units; one unit is at most 3 UTF-8 bytes). */
export function utf8Exceeds(text: string, limit: number): boolean {
  if (text.length * 3 <= limit) return false;
  return new TextEncoder().encode(text).byteLength > limit;
}

function isLoopback(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  return h === 'localhost' || h.endsWith('.localhost') || h === '::1' || /^127(\.\d{1,3}){3}$/.test(h)
}

/** Validate a service base URL. The API key rides every dial as a bearer
 * header, so plaintext http/ws is refused unless the host is loopback (local
 * test servers) or `allowInsecure` is set explicitly. */
function parseServiceUrl(url: string): URL {
  const bad = () => new TypeError(`baseUrl must be an absolute https:// or wss:// URL, got ${JSON.stringify(url)}`)
  let u: URL
  try {
    u = new URL(url)
  } catch {
    throw bad()
  }
  if (!['https:', 'wss:', 'http:', 'ws:'].includes(u.protocol) || !u.hostname) throw bad()
  return u
}

export function checkBaseUrl(url: string, allowInsecure = false): string {
  const u = parseServiceUrl(url)
  const scheme = u.protocol.replace(/:$/, '')
  if (u.username || u.password) throw new TypeError('baseUrl must not embed credentials; pass apiKey instead')
  if ((scheme === 'http' || scheme === 'ws') && !allowInsecure && !isLoopback(u.hostname)) {
    throw new TypeError(
      `refusing plaintext baseUrl ${JSON.stringify(url)}: the API key would be sent unencrypted. ` +
        'Use https:// or wss://, or pass allowInsecure: true for a trusted network.',
    )
  }
  return url
}

/** A non-WS transport could not be established (fallback signal in auto). */
export class TransportDialError extends Error {}

/** The WS dial was refused with 503/429/502 — worth a backoff redial (§7).
 * 502 is the hub realtime relay's "member SFU refused the upgrade" — transient
 * while a game server is being re-allocated. */
export class DialRefused extends Error {
  constructor(readonly status: number) {
    super(`dial refused: ${status}`)
  }
}

// ---------------------------------------------------------------------------
// platform seams — minimal structural types (no DOM lib in this package)
// ---------------------------------------------------------------------------

interface WtReader {
  read(): Promise<{ value: Uint8Array | undefined; done: boolean }>
}

interface WtWriter {
  write(chunk: Uint8Array): Promise<void>
  close(): Promise<void>
}

interface WtBidirectionalStream {
  readable: { getReader(): WtReader }
  writable: { getWriter(): WtWriter }
}

interface WtSession {
  ready: Promise<void>
  closed: Promise<void>
  createBidirectionalStream(): Promise<WtBidirectionalStream>
  close(): void
  /** Diagnostic-only (WHATWG WebTransport): watched when wire debugging is
   * on so server-initiated unidi streams/datagrams are never silently lost. */
  incomingUnidirectionalStreams?: { getReader(): { read(): Promise<{ value: unknown; done: boolean }> } }
  datagrams?: { readable?: { getReader(): { read(): Promise<{ value: Uint8Array | undefined; done: boolean }> } } }
}

/** `new WebTransport(url, { serverCertificateHashes })` (WHATWG WebTransport). */
type WtCtor = new (
  url: string,
  options: { serverCertificateHashes: Array<{ algorithm: 'sha-256'; value: Uint8Array }> },
) => WtSession

interface RtcDataChannel {
  readyState: 'open' | 'connecting' | 'closing' | 'closed'
  send(data: string): void
  close(): void
  onmessage: ((ev: { data: unknown }) => void) | null
  onclose: (() => void) | null
  onopen: (() => void) | null
}

interface RtcPeerConnection {
  connectionState: 'new' | 'connecting' | 'connected' | 'disconnected' | 'failed' | 'closed'
  iceConnectionState: string
  localDescription: { sdp: string } | null
  createDataChannel(label: string, init?: { negotiated?: boolean; id?: number }): RtcDataChannel
  addTransceiver(kind: 'audio' | 'video', init: { direction: 'sendonly' | 'recvonly' | 'sendrecv' | 'inactive' }): unknown
  createOffer(): Promise<{ type: 'offer'; sdp: string }>
  setLocalDescription(desc: { type: string; sdp: string }): Promise<void>
  setRemoteDescription(desc: { type: string; sdp: string }): Promise<void>
  close(): void
  onconnectionstatechange: (() => void) | null
}

/** `new RTCPeerConnection(config)` (W3C WebRTC). */
type RtcCtor = new (config: { iceServers: never[] }) => RtcPeerConnection

/** Node `ws` emitter surface (plus the browser-WebSocket addEventListener). */
interface WsLike {
  send(data: string): void
  close(): void
  addEventListener?(type: string, cb: (ev: { data?: unknown; code?: number; reason?: string }) => void, opts?: { once?: boolean }): void
  on?(event: string, cb: (...args: never[]) => void): unknown
  once?(event: string, cb: (...args: never[]) => void): unknown
  off?(event: string, cb: (...args: never[]) => void): unknown
  removeAllListeners?(): unknown
}

/** `new WebSocket(url, { headers, maxPayload, followRedirects })` from the `ws` package. */
type WsCtor = new (
  url: string,
  options: { headers: Record<string, string>; maxPayload: number; followRedirects: false },
) => WsLike

/** Browser `new WebSocket(url, protocols)`: no options object, no headers. */
type BrowserWsCtor = new (url: string, protocols: string[]) => WsLike

/** Node ships no WebTransport. When the global is missing on Node, load the
 * maintained ponyfill @fails-components/webtransport (WHATWG-shaped client
 * over HTTP/3; the native quiche binding ships prebuilt, no compile on
 * install — live-verified against prod lax 2026-11-18). Browsers have a
 * native and never touch this path; the runtime-built specifier keeps
 * browser bundlers from resolving the import into their bundles. WebRTC
 * stays ws-only on Node: werift 0.27.0 completes the SDP exchange but its
 * ICE/DTLS never opens the datachannel against the lax SFU (phase-logged
 * 30 s, 2026-11-18), and no prebuilt W3C-shaped alternative was validated. */
async function nodePonyfill(): Promise<unknown | undefined> {
  const env = globalThis as typeof globalThis & { process?: { versions?: { node?: string } } }
  if (typeof env.process?.versions?.node !== 'string') return undefined
  try {
    const pkg = '@fails' + '-components/webtransport'
    const mod = (await import(pkg)) as { WebTransport?: unknown }
    // The HTTP/3 binding (@fails-components/webtransport-transport-http3-quiche)
    // is OPTIONAL: it carries a compile-on-install lifecycle script, so the SDK
    // never ships it as a dependency (a missing binding must degrade to ws,
    // never break install). The base package's own `quicheLoaded` promise
    // RESOLVES undefined on a missing binding (its internal catch swallows the
    // import failure) and would silently fall back to WebTransport-over-HTTP/2,
    // which the hub does not serve — probe the binding with our own import and
    // refuse the rung when it is absent. Apps that want Node QUIC install it.
    const binding = await import('@fails' + '-components/webtransport-transport-http3-quiche')
      .then(() => true, () => false)
    if (!binding) return undefined
    return mod.WebTransport ?? undefined
  } catch {
    return undefined // ponyfill not loadable on this platform: caller falls back
  }
}

function isNodeRuntime(): boolean {
  const env = globalThis as typeof globalThis & { process?: { versions?: { node?: string } } }
  return typeof env.process?.versions?.node === 'string'
}

function globalCtor(name: string): unknown {
  // Cross-runtime constructor probe: this package's tsconfig has no DOM/node
  // lib, so globalThis is not typed for WebTransport/RTCPeerConnection.
  const g = globalThis as typeof globalThis & Record<string, unknown>
  const value = g[name]
  return typeof value === 'function' ? value : undefined
}

// ---------------------------------------------------------------------------
// wire contract
// ---------------------------------------------------------------------------

export interface Wire {
  readonly kind: Transport
  /** Fire-and-forget send of one JSON event. Throws once the wire is closed. */
  sendJson(obj: unknown): void
  onMessage(cb: (raw: string) => void): void
  onClose(cb: (code?: number, reason?: string) => void): void
  close(): Promise<void>
}

export interface WireOptions {
  transport: Transport
  /** https:// base of the inference proxy (POST /v1/realtime/calls). */
  apiBaseUrl: string
  apiKey: string
  model: string
  /** Client-chosen sticky id the calls edge requires (?dcid): reconnects
   * with the same id re-bind to the same member ("first caller binds"). */
  dcid: string
  /** wss://…/v1/realtime?model=… (the WS dial URL). */
  wsUrl: string
  /** The calls POST answered 202 session.queued (see {@link postCall}): the
   * hub's queue status, `ticket` included. Called once per 202. */
  onQueued?: (status: CallQueued) => void
  /** Aborts the dial: its in-flight calls POST and the queued wait between
   * re-POSTs. An abandoned dial must leave the hub's queue, never be admitted
   * later for a client that is gone. */
  signal?: AbortSignal
  /** The QUIC calls POST opened a call the hub can hang up (its `call_id`).
   * {@link connectWire} hangs it up when it abandons the dial. */
  onCall?: (callId: string) => void
}

export type WireDialer = (opts: WireOptions) => Promise<Wire>

// ---------------------------------------------------------------------------
// shared helpers
// ---------------------------------------------------------------------------

/** A dial deadline that queued progress restarts (each 202 session.queued).
 * `extraMs` is the Retry-After wait the SDK spends before its re-POST: the
 * restarted budget covers that wait AND the re-POST, never the wait alone. */
function dialBudget(ms: number, label: string): { expired: Promise<never>; restart(extraMs: number): void; clear(): void } {
  const { promise: expired, reject } = Promise.withResolvers<never>()
  const fire = (): void => reject(new TransportDialError(`${label} timed out after ${ms}ms`))
  let timer = setTimeout(fire, ms)
  return {
    expired,
    restart: (extraMs) => {
      clearTimeout(timer)
      timer = setTimeout(fire, ms + extraMs)
    },
    clear: () => clearTimeout(timer),
  }
}

/** The calls POST's 202 body: the WS lane's `session.queued` status plus the
 * queue `ticket` and the hub's stated deadline `expires_at` (epoch ms, hub
 * clock). The SDK adds `retry_after_ms` (its wait before the next re-POST)
 * and `transport` (the dial that is queued). */
export interface CallQueued {
  type: 'session.queued'
  ticket: string
  expires_at?: number
  waited_ms?: number
  position?: number | null
  retry_after_ms?: number
  transport?: 'quic' | 'webrtc'
}

/** Longest Retry-After honored between queued re-POSTs: the hub stops
 * admitting a queued row whose polls have been silent for 10 s. */
const QUEUED_RETRY_CAP_MS = 5_000
/** The hub bounds a queued dial itself (≤ 60 s, then the typed 504); this
 * only stops a server that would answer 202 forever. */
const QUEUED_MAX_MS = 120_000

function parseQueued(raw: unknown): CallQueued {
  const q = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
  if (typeof q.ticket !== 'string' || q.ticket === '') throw new TransportDialError('queued calls answer carries no ticket')
  return { ...q, type: 'session.queued', ticket: q.ticket } as CallQueued
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>()
  if (signal?.aborted) {
    reject(signal.reason)
    return promise
  }
  const onAbort = (): void => {
    clearTimeout(timer)
    reject(signal?.reason)
  }
  const timer = setTimeout(() => {
    signal?.removeEventListener('abort', onAbort)
    resolve()
  }, ms)
  signal?.addEventListener('abort', onAbort, { once: true })
  return promise
}

/** POST /v1/realtime/calls asking for the queued answer (`Prefer:
 * respond-async`). A dial the pool cannot admit at once answers 202
 * session.queued with a ticket: report it (`onQueued`), wait Retry-After, and
 * re-POST the SAME body with `ticket=` — the hub re-polls the same
 * caller-bound queue row, so the place in line is kept — until the
 * admission's answer or a terminal status. A hub without the 202 holds the
 * POST instead (the old behavior). Never follows a redirect: the bearer key
 * must not be replayed elsewhere. */
export async function postCall(
  opts: WireOptions,
  query: Record<string, string>,
  body?: { data: string; contentType: string },
): Promise<Response> {
  const url = new URL(`${opts.apiBaseUrl.replace(/\/+$/, '')}/v1/realtime/calls`)
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v)
  const headers: Record<string, string> = { authorization: `Bearer ${opts.apiKey}`, prefer: 'respond-async' }
  if (body) headers['content-type'] = body.contentType
  const init: RequestInit = { method: 'POST', headers, body: body?.data, redirect: 'error', signal: opts.signal }
  const started = Date.now()
  for (;;) {
    const res = await fetch(url.toString(), init)
    if (res.status !== 202) return res
    const queued = parseQueued(await res.json().catch(() => null))
    if (Date.now() - started > QUEUED_MAX_MS) throw new TransportDialError('calls POST still queued past the hub bound')
    queued.retry_after_ms = retryAfterMs(res.headers.get('retry-after'))
    wdbg(`dial queued ticket=${queued.ticket} waited_ms=${String(queued.waited_ms)}`)
    opts.onQueued?.(queued)
    url.searchParams.set('ticket', queued.ticket)
    await sleep(queued.retry_after_ms, opts.signal)
  }
}

/** Retry-After (seconds) as the wait before the next queued re-POST: 1 s
 * when absent or malformed, never past QUEUED_RETRY_CAP_MS. */
function retryAfterMs(header: string | null): number {
  const seconds = Number(header ?? 1)
  return Number.isFinite(seconds) && seconds >= 0 ? Math.min(seconds * 1000, QUEUED_RETRY_CAP_MS) : 1000
}

/** certHashes entries: the gateway serves base64 sha-256; tolerate lowercase hex. */
export function hashToBytes(h: string): Uint8Array {
  if (h.length === 64 && /^[0-9a-fA-F]+$/.test(h)) {
    const out = new Uint8Array(32)
    for (let i = 0; i < 32; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16)
    return out
  }
  let bin: string
  try {
    bin = atob(h)
  } catch {
    throw new TransportDialError(`certHashes entry is neither base64 nor hex sha-256: ${h}`)
  }
  if (bin.length !== 32) throw new TransportDialError(`certHashes entry is neither base64 nor hex sha-256: ${h}`)
  const out = new Uint8Array(32)
  for (let i = 0; i < 32; i++) out[i] = bin.charCodeAt(i)
  return out
}

/** Incremental NDJSON splitter: feed bytes, get complete lines. A partial
 * line longer than `maxLineBytes` is discarded and sets `overflowed` instead
 * of growing without bound; complete lines from the same chunk are still
 * returned. */
export class NdjsonSplitter {
  private buf = ''
  overflowed = false

  constructor(private readonly maxLineBytes = MAX_LINE_BYTES) {}

  push(text: string): string[] {
    this.buf += text
    const out: string[] = []
    for (;;) {
      const i = this.buf.indexOf('\n')
      if (i < 0) break
      const line = this.buf.slice(0, i)
      this.buf = this.buf.slice(i + 1)
      if (line.trim()) out.push(line)
    }
    if (utf8Exceeds(this.buf, this.maxLineBytes)) {
      this.buf = ''
      this.overflowed = true
    }
    return out
  }
}

// ---------------------------------------------------------------------------
// WT control stream: [u32 LE length][msgpack body] — gateway's canonical dance
// ---------------------------------------------------------------------------

type ControlMessage = { t: string; ts?: number; id?: number; token?: string; sessionId?: string }

const WT_CONTROL_FRAME_MAX = 256 * 1024

function encodeWtControlFrame(msg: ControlMessage): Uint8Array {
  const body = msgpackEncode(msg)
  const framed = new Uint8Array(4 + body.byteLength)
  new DataView(framed.buffer).setUint32(0, body.byteLength, true)
  framed.set(body, 4)
  return framed
}

class WtControlDecoder {
  private buf = new Uint8Array(0)

  push(bytes: Uint8Array): ControlMessage[] {
    const merged = new Uint8Array(this.buf.byteLength + bytes.byteLength)
    merged.set(this.buf)
    merged.set(bytes, this.buf.byteLength)
    this.buf = merged
    const out: ControlMessage[] = []
    while (this.buf.byteLength >= 4) {
      const len = new DataView(this.buf.buffer, this.buf.byteOffset).getUint32(0, true)
      if (len > WT_CONTROL_FRAME_MAX) throw new TransportDialError('wt control frame too large')
      if (this.buf.byteLength < 4 + len) break
      const body = this.buf.subarray(4, 4 + len)
      this.buf = this.buf.subarray(4 + len)
      out.push(msgpackDecode(body) as ControlMessage)
    }
    return out
  }
}

// ---------------------------------------------------------------------------
// WebSocket
// ---------------------------------------------------------------------------

/** The close frame's reason string (Node `ws` delivers it as bytes). */
function closeReason(reason: unknown): string | undefined {
  try {
    if (typeof reason === 'string') return reason
    if (reason instanceof Uint8Array) return new TextDecoder().decode(reason)
  } catch {
    // a hostile reason must not break close handling
  }
  return undefined
}

export class WsWire implements Wire {
  readonly kind: Transport = 'ws'
  private messageCb: ((raw: string) => void) | null = null
  private closeCb: ((code?: number, reason?: string) => void) | null = null
  private closed = false

  constructor(private ws: WsLike) {
    if (typeof ws.on === 'function') {
      ws.on('message', (data: unknown) => this.messageCb?.(String(data)))
      ws.on('close', (code: number, reason: unknown) => {
        this.closed = true
        this.closeCb?.(code, closeReason(reason))
      })
      // EventEmitter: an unhandled 'error' throws (crashes the host process);
      // 'close' follows and reports the death through closeCb.
      ws.on('error', () => undefined)
    } else {
      ws.addEventListener?.('message', (ev) => {
        const data = String(ev.data)
        // Browser sockets have no maxPayload: same bound as the Node leg, enforced here.
        if (utf8Exceeds(data, MAX_INBOUND_MESSAGE_BYTES)) {
          console.error(`[sense] ws message exceeds ${MAX_INBOUND_MESSAGE_BYTES} bytes; closing the wire`)
          void this.close()
          return
        }
        this.messageCb?.(data)
      })
      ws.addEventListener?.('close', (ev) => {
        this.closed = true
        this.closeCb?.(ev.code, closeReason(ev.reason))
      })
    }
  }

  sendJson(obj: unknown): void {
    this.ws.send(JSON.stringify(obj))
  }

  onMessage(cb: (raw: string) => void): void {
    this.messageCb = cb
  }

  onClose(cb: (code?: number, reason?: string) => void): void {
    this.closeCb = cb
  }

  close(): Promise<void> {
    if (this.closed) return Promise.resolve() // a closed socket never fires 'close' again
    const { promise, resolve } = Promise.withResolvers<void>()
    if (typeof this.ws.once === 'function') this.ws.once('close', () => resolve())
    else this.ws.addEventListener?.('close', () => resolve(), { once: true })
    this.ws.close()
    return promise
  }
}

/** Dial the WS wire. Node uses the `ws` package (Authorization header).
 * A browser WebSocket cannot set headers, so it carries the client secret
 * in the `openai-insecure-api-key.<secret>` subprotocol (the hub's browser
 * auth door); `realtime` is offered too, but its echo is not required.
 *
 * Dynamic import: `ws` is a Node-only package — a static import would break
 * every browser bundle of this SDK (the platform-specific-module exception). */
export const dialWs: WireDialer = async (opts) => {
  const ws = await newWebSocket(opts)
  const { promise, resolve, reject } = Promise.withResolvers<WsWire>()
  const fail = (err: unknown) => {
    ws.removeAllListeners?.()
    // Keep a no-op 'error' listener: some runtimes (Bun's ws) emit 'error'
    // again after the first, and an EventEmitter 'error' with no listener
    // throws — one refused dial would otherwise crash the host process.
    ws.on?.('error', () => undefined)
    reject(err)
  }
  ws.once?.('unexpected-response', (_req: unknown, res: { statusCode?: number }) => {
    const status = res.statusCode ?? 0
    fail(
      status === 402
        ? new OutOfCreditsError() // admission gate: terminal, never retried
        : status === 503 || status === 429 || status === 502
          ? new DialRefused(status)
          : new TransportDialError(`handshake refused: ${status}`),
    )
  })
  ws.once?.('error', fail)
  if (typeof ws.once !== 'function') {
    // Browser: a refused handshake surfaces only as an opaque 'error' event.
    ws.addEventListener?.('error', () => fail(new TransportDialError('WebSocket dial failed')), { once: true })
  }
  const onOpen = () => {
    ws.off?.('error', fail)
    resolve(new WsWire(ws))
  }
  if (typeof ws.once === 'function') ws.once('open', onOpen)
  else ws.addEventListener?.('open', onOpen, { once: true })
  return promise
}

async function newWebSocket(opts: WireOptions): Promise<WsLike> {
  // Cross-runtime Node probe: globalThis.process is untyped (no node lib here).
  const env = globalThis as typeof globalThis & { process?: { versions?: { node?: string } } }
  if (typeof env.process?.versions?.node === 'string') {
    const { default: WS } = await import('ws')
    const Impl = WS as unknown as WsCtor // `ws`'s typed ctor accepts the structural WsLike surface
    return new Impl(opts.wsUrl, {
      headers: { Authorization: `Bearer ${opts.apiKey}` },
      maxPayload: MAX_INBOUND_MESSAGE_BYTES,
      followRedirects: false,
    })
  }
  // Never dial a browser WebSocket without a secret: it would go out unauthenticated.
  if (opts.apiKey.trim() === '') throw new TransportDialError('browser WebSocket needs a client secret (no header auth)')
  const Impl = globalCtor('WebSocket') as BrowserWsCtor | undefined
  if (Impl === undefined) throw new TransportDialError('no WebSocket implementation on this platform')
  return new Impl(opts.wsUrl, ['realtime', `openai-insecure-api-key.${opts.apiKey}`])
}

// ---------------------------------------------------------------------------
// QUIC / WebTransport
// ---------------------------------------------------------------------------

/** Frame-level wire debugging, opt-in via `globalThis.__SENSE_WIRE_DEBUG`
 * (or SENSE_WIRE_DEBUG=1 on Node): logs every event line both directions
 * with type + size, the dial phase timings, and anything arriving on
 * server-initiated unidi streams or datagrams (which the wire otherwise
 * never reads — silence there must be observable, not assumed). */
function wdbg(msg: string): void {
  const g = globalThis as typeof globalThis & {
    __SENSE_WIRE_DEBUG?: boolean
    process?: { env?: Record<string, string | undefined> }
  }
  const on = g.__SENSE_WIRE_DEBUG === true || g.process?.env?.SENSE_WIRE_DEBUG === '1'
  if (!on) return
  console.log(`[sense-wire ${new Date().toISOString()}] ${msg}`)
}

function wireType(raw: string): string {
  try {
    const ev: unknown = JSON.parse(raw)
    if (typeof ev === 'object' && ev !== null && 'type' in ev) {
      const t: unknown = ev.type
      return typeof t === 'string' ? t : '?'
    }
    return '?'
  } catch {
    return 'unparseable'
  }
}

interface CallsAnswer {
  callId: string
  url: string
  token: string
  certHashes: string[]
  /** The hub's id for the call (`DELETE /v1/realtime/calls/<id>`); not every hub answers one. */
  hangupId?: string
}

/** Validate the /calls answer. An empty certHashes list fails closed: the
 * edge serves a self-signed cert, so without pins the session would rely on
 * platform behavior instead of an explicit authentication decision. */
export function parseCallsAnswer(raw: unknown): CallsAnswer {
  const a = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
  for (const k of ['callId', 'url', 'token'] as const) {
    if (typeof a[k] !== 'string' || a[k] === '') throw new TransportDialError(`calls answer is missing ${k}`)
  }
  const hashes = a.certHashes
  if (!Array.isArray(hashes) || hashes.length === 0 || !hashes.every((h) => typeof h === 'string')) {
    throw new TransportDialError('no certHashes served; refusing unauthenticated QUIC')
  }
  const hangupId = typeof a.call_id === 'string' ? a.call_id : undefined
  return { callId: a.callId as string, url: a.url as string, token: a.token as string, certHashes: hashes as string[], hangupId }
}

/** How long an abandoned dial waits for its hangup before the next transport. */
const HANGUP_TIMEOUT_MS = 2_000

/** Hang up a call this client opened and gave up: the hub frees its seat before
 * it answers. Best effort: a call that is not hung up ends by itself once its
 * connect token expires. `keepalive` lets the request outlive a leaving page. */
async function hangupCall(opts: WireOptions, callId: string, keepalive = false): Promise<void> {
  try {
    const res = await fetch(`${opts.apiBaseUrl.replace(/\/+$/, '')}/v1/realtime/calls/${encodeURIComponent(callId)}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${opts.apiKey}` },
      redirect: 'error',
      signal: AbortSignal.timeout(HANGUP_TIMEOUT_MS),
      keepalive,
    })
    wdbg(`hangup -> ${res.status}`)
  } catch (err) {
    wdbg(`hangup failed: ${errMessage(err)}`)
  }
}

/** Give up a dial: abort its calls POST, close a wire that arrives late, and
 * hang up the call it opened. The hub holds a seat for that call until then, so
 * this finishes before the next transport dials: one client, one seat. */
async function abandonDial(opts: WireOptions, abort: AbortController, reason: unknown, pending?: Promise<Wire>, callId?: string): Promise<void> {
  abort.abort(reason)
  void pending?.then((w) => w.close(), () => undefined)
  if (callId !== undefined) await hangupCall(opts, callId)
}

export class QuicWire implements Wire {
  readonly kind: Transport = 'quic'
  private messageCb: ((raw: string) => void) | null = null
  private closeCb: ((code?: number, reason?: string) => void) | null = null
  private writer: WtWriter | null = null
  private splitter = new NdjsonSplitter()
  private wt: WtSession | null = null
  private closedSent = false

  static available(): boolean {
    // Node has no native WebTransport but the @fails-components ponyfill is a
    // regular dependency; a failed ponyfill load falls back at dial time.
    return globalCtor('WebTransport') !== undefined || isNodeRuntime()
  }

  constructor(private opts: WireOptions) {}

  async connect(): Promise<void> {
    const WT = (globalCtor('WebTransport') as WtCtor | undefined) ??
      ((await nodePonyfill()) as WtCtor | undefined)
    if (WT === undefined) throw new TransportDialError('no WebTransport implementation on this platform')

    const res = await postCall(this.opts, { model: this.opts.model, transport: 'quic', dcid: this.opts.dcid })
    if (res.status === 402) throw new OutOfCreditsError() // admission gate: terminal, never retried
    if (res.status !== 201) {
      throw new TransportDialError(`POST /v1/realtime/calls?transport=quic -> ${res.status}: ${(await res.text()).slice(0, 200)}`)
    }
    const answer = parseCallsAnswer(await res.json())
    if (answer.hangupId) this.opts.onCall?.(answer.hangupId)
    const t0 = Date.now()
    wdbg(`dial POST 201 callId=${answer.callId} url=${answer.url}`)

    const wt = new WT(answer.url, {
      serverCertificateHashes: answer.certHashes.map((h) => ({ algorithm: 'sha-256' as const, value: hashToBytes(h) })),
    })
    this.wt = wt
    await wt.ready
    wdbg(`wt.ready in ${Date.now() - t0}ms`)

    // Diagnostic: server-initiated unidi streams and datagrams are never read
    // by the wire; when debugging is on, prove silence instead of assuming it.
    if (wt.incomingUnidirectionalStreams) {
      void (async () => {
        const reader = wt.incomingUnidirectionalStreams!.getReader()
        let n = 0
        for (;;) {
          const { value, done } = await reader.read()
          if (done) return
          n++
          wdbg(`server unidi stream #${n} opened`)
          void value // (ReadableStream) content intentionally unconsumed; counting is the point
        }
      })().catch(() => undefined)
    }
    if (wt.datagrams?.readable) {
      void (async () => {
        const reader = wt.datagrams!.readable!.getReader()
        let n = 0, bytes = 0
        for (;;) {
          const { value, done } = await reader.read()
          if (done) return
          n++
          bytes += value?.byteLength ?? 0
          if (n <= 5) wdbg(`datagram #${n} ${value?.byteLength ?? 0}B hex=${Array.from((value ?? new Uint8Array()).subarray(0, 16)).map((b) => b.toString(16).padStart(2, '0')).join('')}`)
        }
      })().catch(() => undefined)
    }

    // canonical control dance: msgpack hello {token, sessionId} → hello-ack
    const ctrl = await wt.createBidirectionalStream()
    const ctrlWriter = ctrl.writable.getWriter()
    await ctrlWriter.write(encodeWtControlFrame({ t: 'hello', token: answer.token, sessionId: answer.callId }))
    const helloAcked = Promise.withResolvers<void>()
    const pumpControl = async (): Promise<void> => {
      const reader = ctrl.readable.getReader()
      const decoder = new WtControlDecoder()
      for (;;) {
        const { value, done } = await reader.read()
        if (done) throw new TransportDialError('gateway closed the control stream before hello-ack')
        for (const msg of decoder.push(value!)) {
          if (msg.t === 'hello-ack') {
            helloAcked.resolve()
            wdbg(`hello-ack at +${Date.now() - t0}ms since dial POST`)
          } else if (msg.t === 'ping') {
            // u64 ping ids ride through as Numbers (exact < 2^53);
            // byte-mirror the msgpack body if a gateway ever checks wider ids.
            await ctrlWriter.write(encodeWtControlFrame({ t: 'pong', ts: msg.ts ?? 0, id: msg.id ?? 0 }))
            wdbg(`control S→C ping → pong id=${msg.id ?? 0}`)
          } else {
            wdbg(`control S→C t=${msg.t}`)
          }
        }
      }
    }
    pumpControl().catch((err: unknown) => {
      helloAcked.reject(err)
      this.signalClosed()
    })
    await helloAcked.promise

    // events stream: NDJSON, both directions, exact OpenAI JSON
    const events = await wt.createBidirectionalStream()
    this.writer = events.writable.getWriter()
    wdbg(`events stream open at +${Date.now() - t0}ms`)
    const pumpEvents = async (): Promise<void> => {
      const reader = events.readable.getReader()
      const decoder = new TextDecoder()
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        for (const line of this.splitter.push(decoder.decode(value, { stream: true }))) {
          wdbg(`S→C ${wireType(line)} ${line.length}B`)
          this.messageCb?.(line)
        }
        if (this.splitter.overflowed) {
          throw new TransportDialError(`events line exceeds ${MAX_LINE_BYTES} bytes`)
        }
      }
    }
    pumpEvents()
      .catch((err: unknown) => {
        // read side died — report closed below
        if (err instanceof TransportDialError) console.error(`[sense] quic events stream rejected: ${err.message}`)
      })
      // Close the session itself, not just report it: the control pump and
      // transport must not outlive a rejected events stream.
      .finally(() => void this.close())
    wt.closed.then(() => this.signalClosed()).catch(() => this.signalClosed())
  }

  private signalClosed(): void {
    if (this.closedSent) return
    this.closedSent = true
    this.closeCb?.()
  }

  sendJson(obj: unknown): void {
    if (this.writer === null || this.closedSent) throw new TransportDialError('quic wire closed')
    const line = JSON.stringify(obj)
    wdbg(`C→S ${wireType(line)} ${line.length}B`)
    // Writes are not awaited, so this send path does not apply backpressure.
    this.writer.write(new TextEncoder().encode(line + '\n')).catch(() => this.signalClosed())
  }

  onMessage(cb: (raw: string) => void): void {
    this.messageCb = cb
  }

  onClose(cb: (code?: number) => void): void {
    this.closeCb = cb
  }

  async close(): Promise<void> {
    // wt.close() resets the send stream and drops what has not left it. Close
    // the event stream first: that flushes queued writes (session.close()'s
    // own urun.session.end) and ends the stream cleanly. Bounded: a stalled
    // writer must not hang close().
    if (this.writer !== null && !this.closedSent) {
      const { promise: bound, resolve } = Promise.withResolvers<void>()
      const timer = setTimeout(resolve, 250)
      await Promise.race([this.writer.close().catch(() => undefined), bound])
      clearTimeout(timer)
    }
    try {
      this.wt?.close()
    } catch {
      // already closed
    }
    this.signalClosed()
  }
}

// ---------------------------------------------------------------------------
// WebRTC
// ---------------------------------------------------------------------------

export class RtcWire implements Wire {
  readonly kind: Transport = 'webrtc'
  private messageCb: ((raw: string) => void) | null = null
  private closeCb: ((code?: number, reason?: string) => void) | null = null
  private pc: RtcPeerConnection | null = null
  private dc: RtcDataChannel | null = null
  /** Drops the `pagehide` listener of a live call. */
  private unwatchPage: (() => void) | null = null

  static available(): boolean {
    // Browser-only today: Node has no maintained W3C-shaped WebRTC that
    // interoperates with the lax SFU without compiling on install
    // (werift evidence above), so Node keeps ws for this rung.
    return globalCtor('RTCPeerConnection') !== undefined
  }

  constructor(private opts: WireOptions) {}

  async connect(): Promise<void> {
    const RTCP = globalCtor('RTCPeerConnection') as RtcCtor | undefined
    if (RTCP === undefined) throw new TransportDialError('no RTCPeerConnection on this platform')

    // No STUN/TURN: the SFU is reached via host candidates on its announced ports.
    const pc = new RTCP({ iceServers: [] })
    this.pc = pc
    // The SFU writes server events as raw JSON on SCTP stream 0 with no DCEP
    // handshake: a client-DCEP channel never receives them. A negotiated id-0
    // channel registers stream 0 directly (same fix as the Python SDK).
    const dc = pc.createDataChannel('oai-events', { negotiated: true, id: 0 })
    this.dc = dc
    // The SDK's media rides the event channel as JSON; the audio m-line exists
    // so the SFU's sendrecv merge can answer. It must be sendrecv: the media
    // edge rejects an offer without a=ssrc lines, and browsers emit none for a
    // recvonly m-line. No track is attached, so no RTP is ever sent.
    pc.addTransceiver('audio', { direction: 'sendrecv' })

    dc.onmessage = (ev) => {
      const data = ev.data
      const tooBig =
        typeof data === 'string'
          ? utf8Exceeds(data, MAX_INBOUND_MESSAGE_BYTES)
          : (data as ArrayBuffer).byteLength > MAX_INBOUND_MESSAGE_BYTES
      if (tooBig) {
        // Same bound as the WS leg: end the wire rather than parse it.
        console.error(`[sense] webrtc message exceeds ${MAX_INBOUND_MESSAGE_BYTES} bytes; closing the wire`)
        void this.close()
        return
      }
      this.messageCb?.(typeof data === 'string' ? data : new TextDecoder().decode(data as ArrayBuffer))
      if (typeof data === 'string') wdbg(`S→C ${wireType(data)} ${data.length}B`)
    }
    const died = () => {
      this.unwatchPage?.()
      this.closeCb?.()
    }
    dc.onclose = died
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') died()
    }

    await pc.setLocalDescription(await pc.createOffer())
    const res = await postCall(
      this.opts,
      { model: this.opts.model, dcid: this.opts.dcid },
      { data: pc.localDescription!.sdp, contentType: 'application/sdp' },
    )
    if (res.status === 402) throw new OutOfCreditsError() // admission gate: terminal, never retried
    if (res.status !== 201) {
      throw new TransportDialError(`POST /v1/realtime/calls -> ${res.status}: ${(await res.text()).slice(0, 200)}`)
    }
    this.watchPage(pc, dc, res.headers.get('location')?.split('/').pop())
    await pc.setRemoteDescription({ type: 'answer', sdp: await res.text() })
    await this.waitDcOpen()
  }

  /** A page that closes or navigates away ends its call, so the seat it held can
   * take the next caller. `pagehide`, not `visibilitychange`: a hidden page
   * keeps its call. Node fires neither. */
  private watchPage(pc: RtcPeerConnection, dc: RtcDataChannel, callId: string | undefined): void {
    const page = globalThis as unknown as {
      addEventListener?(type: string, cb: () => void, opts?: { once: boolean }): void
      removeEventListener?(type: string, cb: () => void): void
    }
    if (page.addEventListener === undefined) return
    const leave = () => {
      this.unwatchPage?.()
      // Silent: a close callback makes the session redial, and a page that is
      // leaving must not take a seat again.
      dc.onclose = null
      pc.onconnectionstatechange = null
      pc.close()
      if (callId) void hangupCall(this.opts, callId, true)
      // A page restored from the back/forward cache learns its wire died.
      page.addEventListener!('pageshow', () => this.closeCb?.(), { once: true })
    }
    page.addEventListener('pagehide', leave)
    this.unwatchPage = () => page.removeEventListener?.('pagehide', leave)
  }

  private async waitDcOpen(): Promise<void> {
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    const dc = this.dc!
    const pc = this.pc!
    if (dc.readyState === 'open') return
    const poll = setInterval(() => {
      if (pc.connectionState === 'failed' || pc.iceConnectionState === 'failed') {
        clearInterval(poll)
        reject(new TransportDialError('peer connection failed before datachannel open'))
      }
    }, 100)
    dc.onopen = () => {
      clearInterval(poll)
      resolve()
    }
    await promise
  }

  sendJson(obj: unknown): void {
    if (this.dc === null || this.dc.readyState !== 'open') throw new TransportDialError('webrtc wire closed')
    const line = JSON.stringify(obj)
    wdbg(`C→S ${wireType(line)} ${line.length}B`)
    this.dc.send(line)
  }

  onMessage(cb: (raw: string) => void): void {
    this.messageCb = cb
  }

  onClose(cb: (code?: number) => void): void {
    this.closeCb = cb
  }

  async close(): Promise<void> {
    this.unwatchPage?.()
    try {
      this.dc?.close()
    } catch {
      // already closed
    }
    try {
      this.pc?.close()
    } catch {
      // already closed
    }
    this.closeCb?.()
  }
}

// ---------------------------------------------------------------------------
// selection
// ---------------------------------------------------------------------------

/** Dial order. Auto = quic → webrtc → ws, skipping platforms without the
 * client stack. Explicit overrides dial exactly one. */
export function transportOrder(transport: Transport): Array<'quic' | 'webrtc' | 'ws'> {
  if (transport !== 'auto') return [transport]
  const order: Array<'quic' | 'webrtc' | 'ws'> = []
  if (QuicWire.available()) order.push('quic')
  if (RtcWire.available()) order.push('webrtc')
  order.push('ws')
  return order
}

export const defaultDialers: Record<'quic' | 'webrtc' | 'ws', WireDialer> = {
  ws: dialWs,
  quic: async (opts) => {
    const wire = new QuicWire(opts)
    try {
      await wire.connect()
    } catch (err) {
      await wire.close()
      throw err
    }
    return wire
  },
  webrtc: async (opts) => {
    const wire = new RtcWire(opts)
    try {
      await wire.connect()
    } catch (err) {
      await wire.close()
      throw err
    }
    return wire
  },
}

export async function connectWire(
  opts: WireOptions,
  dialers: Partial<Record<'quic' | 'webrtc' | 'ws', WireDialer>> = {},
): Promise<Wire> {
  const dial = (name: 'quic' | 'webrtc' | 'ws', o: WireOptions): Promise<Wire> =>
    dialers[name] ? dialers[name]!(o) : defaultDialers[name](o)
  for (const name of transportOrder(opts.transport)) {
    if (name === 'ws') {
      console.info('[sense] transport=ws')
      return await dial('ws', opts)
    }
    // A dial that times out, fails or is abandoned aborts its calls POST: the
    // hub then withdraws it from the queue instead of admitting a dial no
    // client will complete.
    const abort = new AbortController()
    const budget = dialBudget(TRANSPORT_DIAL_TIMEOUT_MS[name], `transport=${name} dial`)
    let pending: Promise<Wire> | undefined
    let callId: string | undefined
    try {
      // Inside the try: a dialer that throws synchronously takes the same
      // fallback path as a rejected dial, and `finally` clears the budget.
      pending = dial(name, {
        ...opts,
        signal: opts.signal ? AbortSignal.any([opts.signal, abort.signal]) : abort.signal,
        onCall: (id) => {
          callId = id
        },
        onQueued: (status) => {
          budget.restart(status.retry_after_ms ?? 0)
          opts.onQueued?.({ ...status, transport: name })
        },
      })
      const wire = await Promise.race([pending, budget.expired])
      console.info(`[sense] transport=${name} live`)
      return wire
    } catch (err) {
      await abandonDial(opts, abort, err, pending, callId)
      if (opts.transport !== 'auto' || opts.signal?.aborted) throw err
      console.info(`[sense] transport=${name} failed (${errMessage(err)}) — falling back`)
    } finally {
      budget.clear()
    }
  }
  throw new TransportDialError('no usable transport (auto order exhausted)')
}
