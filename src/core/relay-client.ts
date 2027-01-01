import type { z } from 'zod'
import { TrystError, type TrystErrorDetails } from './errors'
import { textOf } from './read-text'
import { AckResponse, Delivered, HEARTBEAT, LONGEST_ANSWER, PATHS, POLL_HOLD, type ReadBox, ReadResponse, RelayFailure, type RelayErrorCode, SendResponse, type SendRequest } from './wire'

const ANSWER_WAIT = 10_000
/** A stream is closed and opened again this often, so its mailboxes follow the day (mailbox.ts). */
export const STREAM_LIFETIME = 5 * 60_000
const LONGEST_LINE = 400_000
/** How many answers one read may take when the relay has more. The next read brings the rest. */
const READ_ROUNDS = 8
/** A relay is asked again a second after the last time at the earliest, however fast it answers. */
const SHORTEST_ROUND = 1000

/** What the client needs of fetch. A browser page passes one that runs in a sandboxed frame, so the relay sees no origin (docs/privacy.md, fix 1). */
export type Fetch = (url: string, init: RequestInit) => Promise<Response>

export class RelayError extends TrystError {
  override name = 'RelayError'
  /** False only when no connection was made, so the relay certainly never got the request. A relay that refuses it may be lying. */
  readonly maybeReceived: boolean
  /** The relay takes requests, but this one can't be streamed: something in between holds the answer back. */
  readonly noStream: boolean

  constructor(code: 'RELAY_UNREACHABLE' | 'RELAY_REFUSED', message: string, { maybeReceived = true, noStream = false, ...details }: TrystErrorDetails & { maybeReceived?: boolean; noStream?: boolean } = {}) {
    super(code, message, details)
    this.maybeReceived = maybeReceived
    this.noStream = noStream
  }
}

/** Codes Bun gives a connection that never opened. Browsers don't say, so there it stays unknown. */
const NEVER_CONNECTED = new Set(['ConnectionRefused', 'FailedToOpenSocket', 'ENOTFOUND', 'ECONNREFUSED'])

const REFUSALS: Record<RelayErrorCode, string> = {
  BAD_REQUEST: "didn't understand the request",
  BAD_SIGNATURE: 'says the message is signed wrongly',
  TOO_LARGE: 'says the message is too large',
  RATE_LIMITED: 'is getting too many requests from here',
  MAILBOX_FULL: 'has no room left for this connection',
  RELAY_FULL: 'is full',
}

/** One name for every program, rather than its runtime and version. A browser sends its own name whatever we do, and in Safari and Firefox this header would need a preflight. */
const NAME: Record<string, string> = 'document' in globalThis || 'WorkerGlobalScope' in globalThis ? {} : { 'user-agent': 'tryst' }

const hostOf = (url: string) => new URL(url).host

/** Talks to one relay. It sends nothing about the program it runs in: no origin, no referrer, no cookies, and one name for every client. */
export class RelayClient {
  readonly url: string
  readonly #fetch: Fetch

  constructor(url: string, fetcher: Fetch = (input, init) => fetch(input, init)) {
    this.url = url
    this.#fetch = fetcher
  }

  /** Leaves a message in a mailbox. Sending the same one again changes nothing. */
  async send(request: SendRequest, signal?: AbortSignal): Promise<{ duplicate: boolean }> {
    return this.#json(PATHS.send, request, SendResponse, ANSWER_WAIT, signal)
  }

  /** What's in the mailboxes now, or, with `poll`, as soon as something is. */
  async read(boxes: readonly ReadBox[], wait: 'now' | 'poll', signal?: AbortSignal): Promise<Delivered[]> {
    const all: Delivered[] = []
    let current = boxes
    let how = wait
    for (let round = 0; round < READ_ROUNDS; round++) {
      const { messages, more } = await this.#json(PATHS.read, { boxes: current, wait: how }, ReadResponse, ANSWER_WAIT + (how === 'poll' ? POLL_HOLD : 0), signal)
      const mine = messages.filter((m) => m.box < boxes.length)
      all.push(...mine)
      if (!more || !mine.length) break
      how = 'now'
      current = current.map((box, i) => {
        const last = mine.findLast((m) => m.box === i)
        return last ? { ...box, after: last.cursor } : box
      })
    }
    return all
  }

  /** Deletes messages that have been read and saved. */
  async ack(box: ReadBox, ids: readonly string[], signal?: AbortSignal): Promise<void> {
    await this.#json(PATHS.ack, { readKey: box.readKey, writeKey: box.writeKey, ids }, AckResponse, ANSWER_WAIT, signal)
  }

  /**
   * Messages as they arrive, until the signal, the relay or STREAM_LIFETIME
   * ends it. The first batch is empty and comes when the stream opens. Fails
   * with `noStream` when it opens but nothing comes through.
   */
  async *stream(boxes: readonly ReadBox[], signal: AbortSignal): AsyncGenerator<Delivered[]> {
    const quiet = new AbortController()
    let opened = false
    const alarm = () => setTimeout(() => quiet.abort(), opened ? HEARTBEAT * 2.5 : ANSWER_WAIT)
    let timer = alarm()
    const lifetime = AbortSignal.timeout(STREAM_LIFETIME)
    const all = AbortSignal.any([signal, quiet.signal, lifetime])
    let connected = false
    try {
      const response = await this.#post(PATHS.read, { boxes, wait: 'stream' }, all)
      connected = true
      const reader = response.body?.getReader()
      if (!reader) throw new RelayError('RELAY_UNREACHABLE', `${hostOf(this.url)} can't stream here`, { noStream: true })
      const decoder = new TextDecoder()
      let pending = ''
      for (;;) {
        const chunk = await reader.read()
        const value: unknown = chunk.value
        if (chunk.done || !(value instanceof Uint8Array)) return
        clearTimeout(timer)
        const first = !opened
        opened = true
        timer = alarm()
        pending += decoder.decode(value, { stream: true })
        const lines = pending.split('\n')
        pending = lines.pop() ?? ''
        if (pending.length > LONGEST_LINE) throw tooMuch(this.url)
        const batch = lines.filter((line) => line.startsWith('data: ')).flatMap((line) => {
          const message = Delivered.safeParse(parseJson(line.slice(6))).data
          return message && message.box < boxes.length ? [message] : []
        })
        if (first || batch.length) yield batch
      }
    } catch (error) {
      if (signal.aborted || lifetime.aborted) return
      if (error instanceof RelayError) throw error
      throw new RelayError('RELAY_UNREACHABLE', `The connection to ${hostOf(this.url)} broke`, { retryable: true, noStream: connected && !opened, cause: error })
    } finally {
      clearTimeout(timer)
      quiet.abort()
    }
  }

  async #post(path: string, body: unknown, signal: AbortSignal): Promise<Response> {
    let response: Response
    try {
      response = await this.#fetch(`${this.url}${path}`, {
        method: 'POST',
        // text/plain spares browsers a preflight request, which would double the traffic.
        headers: { 'content-type': 'text/plain', ...NAME },
        body: JSON.stringify(body),
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
        redirect: 'error',
        signal,
      })
    } catch (cause) {
      const code = typeof cause === 'object' && cause !== null && 'code' in cause ? cause.code : undefined
      throw new RelayError('RELAY_UNREACHABLE', `The relay at ${hostOf(this.url)} doesn't answer`, { retryable: true, maybeReceived: !(typeof code === 'string' && NEVER_CONNECTED.has(code)), cause })
    }
    if (response.ok) return response
    const failure = RelayFailure.safeParse(parseJson(await textOf(response.body, LONGEST_REFUSAL).catch(() => ''))).data?.error
    // Anything but a relay's own refusal is a proxy in front of a relay that's down.
    if (!failure) throw new RelayError('RELAY_UNREACHABLE', `The relay at ${hostOf(this.url)} answers with an error (HTTP ${response.status})`, { retryable: true })
    const busy = failure === 'RATE_LIMITED' || failure === 'RELAY_FULL'
    throw new RelayError(busy ? 'RELAY_UNREACHABLE' : 'RELAY_REFUSED', `The relay at ${hostOf(this.url)} ${REFUSALS[failure]}`, { retryable: busy })
  }

  async #json<T>(path: string, body: unknown, schema: z.ZodType<T>, wait: number, signal?: AbortSignal): Promise<T> {
    const timeout = AbortSignal.timeout(wait)
    const response = await this.#post(path, body, signal ? AbortSignal.any([signal, timeout]) : timeout)
    const text = await textOf(response.body, LONGEST_ANSWER).catch((cause: unknown) => {
      throw new RelayError('RELAY_UNREACHABLE', `The connection to ${hostOf(this.url)} broke`, { retryable: true, cause })
    })
    if (text === null) throw tooMuch(this.url)
    const parsed = schema.safeParse(parseJson(text))
    if (!parsed.success) throw new RelayError('RELAY_UNREACHABLE', `${hostOf(this.url)} doesn't answer like a Tryst relay`)
    return parsed.data
  }
}

const LONGEST_REFUSAL = 4096
const tooMuch = (url: string) => new RelayError('RELAY_REFUSED', `${hostOf(url)} sent more than it should`)

function parseJson(text: string | null): unknown {
  if (text === null) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/** Waits, or returns early when the signal ends it. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted || ms <= 0) return resolve()
    const done = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done)
  })
}

const FIRST_RETRY = 500
const LONGEST_RETRY = 10_000

/** How long to wait before try number `failures`: twice as long each time, a little random, so clients don't all return at once. */
export const retryDelay = (failures: number): number => Math.min(LONGEST_RETRY, FIRST_RETRY * 2 ** Math.min(failures - 1, 10)) * (0.75 + Math.random() / 2)

export type RelayStatus = { type: 'relay-lost'; error: RelayError } | { type: 'relay-back' }

/**
 * Follows mailboxes until the signal ends it: a stream first, long polls where
 * a stream doesn't get through, and trying again, more and more slowly, while
 * the relay is down. `boxes` is asked before each round, for the cursors and
 * the day's mailboxes. Ends when it gives none. `onRound` runs before every
 * round but the first: the relay may have restarted and lost what it held.
 */
export async function* follow(
  relay: RelayClient,
  boxes: () => Promise<ReadBox[]>,
  { signal, onStatus, onRound }: { signal: AbortSignal; onStatus?: ((status: RelayStatus) => void) | undefined; onRound?: (() => Promise<void>) | undefined },
): AsyncGenerator<{ boxes: ReadBox[]; messages: Delivered[] }> {
  let failures = 0
  let streams = true
  const answered = () => {
    if (failures) onStatus?.({ type: 'relay-back' })
    failures = 0
  }
  for (let round = 0; !signal.aborted; round++) {
    const current = await boxes()
    if (!current.length) return
    const started = Date.now()
    try {
      if (round > 0) await onRound?.()
      if (streams) {
        for await (const messages of relay.stream(current, signal)) {
          answered()
          if (messages.length) yield { boxes: current, messages }
        }
      } else {
        const messages = await relay.read(current, 'poll', signal)
        answered()
        if (messages.length) yield { boxes: current, messages }
      }
      await sleep(SHORTEST_ROUND - (Date.now() - started), signal)
    } catch (error) {
      if (signal.aborted) return
      if (!(error instanceof RelayError)) throw error
      if (error.noStream) {
        streams = false
        continue
      }
      if (!error.retryable) throw error
      failures++
      if (failures === 1) onStatus?.({ type: 'relay-lost', error })
      await sleep(retryDelay(failures), signal)
    }
  }
}
