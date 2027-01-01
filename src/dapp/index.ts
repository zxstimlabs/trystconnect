import { z } from 'zod'
import { knownBase64Url, randomBytes, toBase64Url } from '../core/bytes'
import { Envelope, envelope, newSession, post, readBox, readBoxes, sendRequest, SessionState, take, write } from '../core/channel'
import { ANSWER_LIFETIME, MAX_SESSION_LIFETIME, PAIRING_LIFETIME, REQUEST_LIFETIME } from '../core/constants'
import { Document } from '../core/document'
import { TrystError, type TrystErrorCode } from '../core/errors'
import { CHECK_NONCE_BYTES, checkCode, checkCommitment, keyPairFrom, newKeyPair, pairingKeys, sessionKeys, transcript } from '../core/keys'
import { type Content, type DappInfo, PairingAnswer, type Proposal, type Taken } from '../core/messages'
import { checkRequest } from '../core/methods'
import { type Fetch, follow, RelayClient, RelayError, type RelayStatus, retryDelay, sleep } from '../core/relay-client'
import { open, seal } from '../core/seal'
import { plainText } from '../core/plain-text'
import type { Store } from '../core/store'
import { pairingCode, pairingUri, relayUrl } from '../core/uri'
import type { Delivered, ReadBox } from '../core/wire'

export { TrystError, type TrystErrorCode } from '../core/errors'
export type { DappInfo } from '../core/messages'
export { memoryStore, type Store } from '../core/store'
export { ProviderRpcError, TrystProvider } from './provider'

/** After a request's expiry, how much longer to wait for an answer: the person may have approved at the last moment. */
const LAST_MOMENT = 15_000
/** How long to wait for the wallet to confirm a cancel. */
const CANCEL_WAIT = 3000
/** How many wrong tries at the wallet's digits end a session. */
const CHECK_TRIES = 3
/** How often a wait looks in the store: another command on the same session may have fetched the answer. */
const STORE_CHECK = 1000

const PairingState = z.object({
  id: z.string(),
  code: z.string(),
  relay: z.string(),
  chains: z.array(z.int()),
  expiresAt: z.number(),
  proposal: Envelope,
  /** The one-time secret key, until the wallet has answered. */
  secret: z.string().nullable(),
  /** The value behind the digits. Told to nobody until an answer is taken. */
  nonce: z.string(),
  outcome: z.union([z.object({ session: z.string() }), z.literal('rejected')]).nullable(),
})
type PairingState = z.infer<typeof PairingState>

const DappSession = SessionState.extend({
  /** The first message to the wallet, which brings it its digits. Sent again until the person has typed them. */
  ready: Envelope.nullable(),
  /** The digits to expect, and how often they were wrong. Null once they were right. */
  check: z.object({ code: z.string(), wrong: z.int() }).nullable(),
})
type DappSession = z.infer<typeof DappSession>

const Answer = z.union([z.object({ result: z.string().nullable() }), z.object({ code: z.string(), message: z.string() })])
type Answer = z.infer<typeof Answer>

const RequestState = z.object({
  id: z.string(),
  session: z.string(),
  chain: z.int(),
  method: z.string(),
  /** The dapp's own words about it. They stay here. */
  note: z.string().nullable(),
  /** The chain a switch asks for: it joins the session if the wallet says yes. */
  adds: z.int().nullable(),
  createdAt: z.number(),
  expiresAt: z.number(),
  /** What was sent, to send again unchanged. Dropped once answered. */
  envelope: Envelope.nullable(),
  /** Whether another call has started to post it too. Then a failure to post it here says nothing about whether it arrived. */
  shared: z.boolean(),
  answer: Answer.nullable(),
})
type RequestState = z.infer<typeof RequestState>

const State = z.object({ version: z.literal(1), pairings: z.array(PairingState), sessions: z.array(DappSession), requests: z.array(RequestState) })
type State = z.infer<typeof State>

export type Pairing = {
  id: string
  /** What the wallet scans: `tryst:0?…`. Anyone who sees it can answer it once, so show it only to the person. */
  uri: string
  expiresAt: number
}
export type Session = {
  id: string
  accounts: string[]
  chains: number[]
  relay: string
  createdAt: number
  expiresAt: number
  /** Whether the person has typed the digits their wallet shows. Until then nothing can be asked of it, and its accounts may be a stranger's. */
  confirmed: boolean
}
export type Request = { chain: number; method: string; params: readonly unknown[] }
export type OpenRequest = {
  id: string
  session: string
  chain: number
  method: string
  note: string | null
  createdAt: number
  expiresAt: number
  state: 'waiting' | 'expired' | 'answered'
  /** What the wallet answered: the result, or why not. */
  answer: { result: string | null } | { code: TrystErrorCode; message: string } | null
}
export type Checked = { state: 'waiting' | 'expired' } | { state: 'answered'; result: string | null }
export type Cancelled = { state: 'cancelled' } | { state: 'answered'; result: string | null } | { state: 'unknown'; expiresAt: number }

export type Status = { type: 'waiting'; expiresAt: number; /** For a request: what to check() if this process stops. */ requestId?: string } | RelayStatus
export type WaitOptions = {
  /** Stops waiting when aborted. For a request, it also takes the request back. */
  signal?: AbortSignal | undefined
  /** Stops waiting after this long, and leaves the pairing or request open. */
  timeoutMs?: number | undefined
  onStatus?: ((status: Status) => void) | undefined
}
/** What the wallet did to a session, as it's read. */
export type DappEvent = { type: 'accounts'; session: string; accounts: string[] } | { type: 'chain'; session: string; chain: number } | { type: 'disconnected'; session: string }

export type StepProgress = { step: number; of: number; /** For check(), should this process stop. */ requestId: string } & ({ state: 'asking' } | { state: 'sent' | 'mined'; hash: string })
export type Steps = {
  chain: number
  /** In order. `transaction` is eth_sendTransaction's parameter; `note` is kept here, for requests(). */
  steps: readonly { transaction: Record<string, unknown>; note?: string | undefined }[]
  /** Resolves when the transaction is mined and worked. Throws when it failed. */
  mined: (hash: string, step: number, signal: AbortSignal | undefined) => Promise<void>
  onStep?: ((progress: StepProgress) => void) | undefined
}

/** Why a plan stopped: `step` (1 for the first) wasn't done, and `hashes` were sent before it, or are the step's own when it was sent and then failed. */
export class StepError extends TrystError {
  override name = 'StepError'
  readonly step: number
  readonly hashes: readonly string[]
  constructor(step: number, hashes: readonly string[], cause: unknown) {
    const known = cause instanceof TrystError ? cause : null
    super(known?.code ?? 'STEP_FAILED', known?.message ?? (cause instanceof Error ? cause.message : String(cause)), { requestId: known?.requestId, retryable: known?.retryable, cause })
    this.step = step
    this.hashes = hashes
  }
}

export type TrystDappOptions = {
  store: Store
  /** The relay for new pairings. Sessions remember their own. */
  relay: string
  /** Who this says it is. The wallet shows it as not verified. */
  dapp: DappInfo
  fetch?: Fetch | undefined
  /** For tests: the clock, in milliseconds. */
  now?: () => number
}

const publicSession = ({ id, accounts, chains, relay, createdAt, expiresAt, check }: DappSession): Session => ({ id, accounts, chains, relay, createdAt, expiresAt, confirmed: check === null })

/** What's believed about a request when its session is gone: the wallet may have done it, and can't say so any more. */
const unknownOutcome = (why: string): Answer => ({ code: 'OUTCOME_UNKNOWN', message: `${why}, so the request may have been signed or sent. Check the account before asking again` })

const notConnected = () => new TrystError('NOT_CONNECTED', 'The wallet is no longer connected. Connect again')

/**
 * The dapp's side: pairs with a wallet, and asks it to sign and send. It holds
 * no wallet keys. Everything it knows is in the store, so each call can be a
 * new process, and several can use one session at once.
 */
export class TrystDapp {
  readonly #document: Document<State>
  readonly #relay: string
  readonly #dapp: DappInfo
  readonly #fetch: Fetch | undefined
  readonly #now: () => number
  readonly #listeners = new Set<(event: DappEvent) => void>()

  constructor({ store, relay, dapp, fetch: fetcher, now = Date.now }: TrystDappOptions) {
    const url = relayUrl(relay)
    if (!url) throw new TrystError('INVALID_PARAMS', 'A relay has to be an https address, or http on this computer')
    this.#relay = url
    this.#dapp = dapp
    this.#fetch = fetcher
    this.#now = now
    this.#document = new Document<State>(
      store,
      State,
      () => ({ version: 1, pairings: [], sessions: [], requests: [] }),
      (state) => {
        const at = now()
        state.pairings = state.pairings.filter((p) => p.expiresAt + LAST_MOMENT > at)
        state.sessions = state.sessions.filter((s) => s.expiresAt > at)
        state.requests = state.requests.filter((r) => r.expiresAt + ANSWER_LIFETIME > at)
      },
    )
  }

  /** Calls `listener` with what wallets do to sessions, as this instance reads it. Returns how to stop. */
  subscribe(listener: (event: DappEvent) => void): () => void {
    this.#listeners.add(listener)
    return () => void this.#listeners.delete(listener)
  }

  #client(url: string): RelayClient {
    return new RelayClient(url, this.#fetch)
  }

  // ── Pairing ────────────────────────────────────────────────────────────────

  /** Makes a one-time code for a wallet to scan, and leaves the proposal on the relay. Fails now if the relay is down. */
  async pair({ chains }: { chains: readonly number[] }, { signal }: { signal?: AbortSignal } = {}): Promise<Pairing> {
    const now = this.#now()
    const keys = newKeyPair()
    // Whole seconds, as the code has them.
    const expiresAt = Math.floor((now + PAIRING_LIFETIME) / 1000) * 1000
    const code = pairingCode({ dappPublic: keys.public, expiresAt, relay: this.#relay })
    const { proposal } = pairingKeys(keys.public)
    const nonce = randomBytes(CHECK_NONCE_BYTES)
    const content: Proposal = { dapp: this.#dapp, chains: [...new Set(chains)], check: toBase64Url(checkCommitment(nonce)) }
    const sealed = seal(proposal.message, content)
    if (!sealed) throw new TrystError('INVALID_PARAMS', "The dapp's description is too long")
    const pairing: PairingState = {
      id: toBase64Url(sealed.id),
      code,
      relay: this.#relay,
      chains: content.chains,
      expiresAt,
      proposal: envelope(sealed, 0, expiresAt),
      secret: toBase64Url(keys.secret),
      nonce: toBase64Url(nonce),
      outcome: null,
    }
    await this.#postProposal(pairing, signal)
    await this.#document.update((state) => void state.pairings.push(pairing))
    return { id: pairing.id, uri: pairingUri(code), expiresAt }
  }

  /**
   * Waits for a wallet to answer a pairing. Throws USER_REJECTED,
   * PAIRING_EXPIRED, or STILL_WAITING after `timeoutMs`. The session can't be
   * used yet: show the person its whole address, and pass the digits their
   * wallet shows to confirm(). Someone else may have seen the code and
   * answered first.
   */
  async waitForWallet(pairingId: string, { signal, timeoutMs, onStatus }: WaitOptions = {}): Promise<Session> {
    const pairing = await this.#pairing(pairingId)
    const finished = () => this.#pairingOutcome(pairingId)
    const already = await finished()
    if (already) return this.#remind(already)
    onStatus?.({ type: 'waiting', expiresAt: pairing.expiresAt })
    const session = await this.#wait({
      relay: this.#client(pairing.relay),
      boxes: async () => [this.#answerBox(pairing)],
      take: (_boxes, messages) => this.#takeAnswers(pairing, messages),
      again: () => this.#postProposal(pairing),
      finished,
      until: pairing.expiresAt,
      options: { signal, timeoutMs, onStatus },
    })
    if (session) return session
    if (signal?.aborted) throw new TrystError('CANCELLED', 'Stopped waiting for the wallet')
    if (this.#now() < pairing.expiresAt) throw new TrystError('STILL_WAITING', "The wallet hasn't answered yet")
    throw new TrystError('PAIRING_EXPIRED', 'No wallet used the code in time. Make a new one')
  }

  /** Looks once: the session, or null when no wallet has answered yet. */
  async checkPairing(pairingId: string): Promise<Session | null> {
    const pairing = await this.#pairing(pairingId)
    const already = await this.#pairingOutcome(pairingId)
    if (already) return this.#remind(already)
    const relay = this.#client(pairing.relay)
    await this.#postProposal(pairing)
    await this.#takeAnswers(pairing, await relay.read([this.#answerBox(pairing)], 'now'))
    const session = await this.#pairingOutcome(pairingId)
    if (!session && this.#now() >= pairing.expiresAt) throw new TrystError('PAIRING_EXPIRED', 'No wallet used the code in time. Make a new one')
    return session ?? null
  }

  /** Brings the wallet its digits again, if they haven't been typed: this command may be a new one, and the last was cut off. */
  async #remind(session: Session): Promise<Session> {
    if (!session.confirmed) await this.#postReady(await this.#session(session.id))
    return session
  }

  /** Makes a code useless: its key is deleted, so no answer to it can be read. */
  async cancelPairing(pairingId: string): Promise<void> {
    const pairing = await this.#document.update((state) => {
      const found = state.pairings.find((p) => p.id === pairingId)
      state.pairings = state.pairings.filter((p) => p !== found || p.outcome !== null)
      return found
    })
    if (pairing && !pairing.outcome) await this.#clearPairing(pairing, null)
  }

  async #pairing(id: string): Promise<PairingState> {
    const pairing = await this.#document.update((state) => state.pairings.find((p) => p.id === id))
    if (!pairing) throw new TrystError('PAIRING_NOT_FOUND', 'There is no such code here, or it has expired. Make a new one')
    return pairing
  }

  /** The session a pairing ended in, undefined while it's open. Throws when the person said no. */
  async #pairingOutcome(id: string): Promise<Session | undefined> {
    const { known, outcome, session } = await this.#document.update((state) => {
      const pairing = state.pairings.find((p) => p.id === id)
      const found = pairing?.outcome
      return { known: pairing !== undefined, outcome: found, session: found && found !== 'rejected' ? state.sessions.find((s) => s.id === found.session) : undefined }
    })
    if (!known) throw new TrystError('CANCELLED', 'The code was cancelled')
    if (outcome === 'rejected') throw new TrystError('USER_REJECTED', 'The connection was rejected in the wallet')
    if (outcome && !session) throw notConnected()
    return session && publicSession(session)
  }

  #answerBox(pairing: PairingState): ReadBox {
    return readBox(toBase64Url(pairingKeys(this.#dappPublic(pairing)).answerMailbox), 0)
  }

  #dappPublic(pairing: PairingState): Uint8Array {
    if (pairing.secret === null) throw new TrystError('PAIRING_USED', 'This code has been used')
    return keyPairFrom(knownBase64Url(pairing.secret)).public
  }

  async #postProposal(pairing: PairingState, signal?: AbortSignal): Promise<void> {
    const { proposal } = pairingKeys(this.#dappPublic(pairing))
    const request = sendRequest(toBase64Url(proposal.mailbox), pairing.proposal, this.#now())
    if (request) await this.#client(pairing.relay).send(request, signal)
  }

  /**
   * Takes the first answer that opens. Others are junk, or come from someone
   * whose proposal, code or key isn't ours: they're ignored, so they can't
   * end the pairing either.
   */
  async #takeAnswers(pairing: PairingState, messages: readonly Delivered[]): Promise<void> {
    if (pairing.secret === null) return
    const now = this.#now()
    if (now >= pairing.expiresAt) return
    for (const message of messages) {
      const body = knownBase64Url(message.body)
      const walletPublic = body.slice(0, 32)
      const hash = transcript({ code: pairing.code, proposalId: knownBase64Url(pairing.proposal.id), proposalBody: knownBase64Url(pairing.proposal.body), walletPublic })
      const keys = (() => {
        try {
          return sessionKeys(knownBase64Url(pairing.secret), walletPublic, hash)
        } catch {
          return null
        }
      })()
      const answer = keys && PairingAnswer.safeParse(open(keys.answer, { id: knownBase64Url(message.id), body }, 32)).data
      if (!keys || !answer) continue
      const session = answer.ok ? this.#newSession(pairing, keys, answer, now) : null
      if (answer.ok && !session) continue
      const took = await this.#document.update((state) => {
        const stored = state.pairings.find((p) => p.id === pairing.id)
        // Another command may have taken the answer just before.
        if (!stored || stored.outcome) return false
        stored.outcome = session ? { session: session.id } : 'rejected'
        stored.secret = null
        if (session) state.sessions.push(session)
        return true
      })
      if (took) {
        if (session) await this.#postReady(session)
        await this.#clearPairing(pairing, message.id)
      }
      return
    }
  }

  #newSession(pairing: PairingState, keys: ReturnType<typeof sessionKeys>, answer: Extract<PairingAnswer, { ok: true }>, now: number): DappSession | null {
    const relay = answer.relay === undefined ? pairing.relay : relayUrl(answer.relay)
    const expiresAt = Math.min(answer.expiresAt * 1000, now + MAX_SESSION_LIFETIME)
    if (!relay || expiresAt <= now || answer.chains.some((chain) => !pairing.chains.includes(chain))) return null
    const session = newSession('dapp', keys, { relay, accounts: answer.accounts, chains: answer.chains, createdAt: now, expiresAt })
    const ready = write(session, { type: 'ready', check: pairing.nonce }, { now })
    return { ...session, ready, check: { code: checkCode(keys.check, knownBase64Url(pairing.nonce)), wrong: 0 } }
  }

  /** Tells the wallet that its answer is the one we took. The relay may be down or lose it, so it's sent again until the person has typed the digits. */
  async #postReady(session: DappSession): Promise<void> {
    if (!session.ready) return
    try {
      await this.#post(session, session.ready)
    } catch (error) {
      if (!(error instanceof RelayError)) throw error
    }
  }

  /**
   * Leaves word of which answer was taken, for wallets that weren't, and
   * deletes the proposal and the answer from the relay: whoever scans the code
   * next learns only that it's used.
   */
  async #clearPairing(pairing: PairingState, taken: string | null): Promise<void> {
    const keys = pairingKeys(this.#dappPublic(pairing))
    const relay = this.#client(pairing.relay)
    const proposals = toBase64Url(keys.proposal.mailbox)
    const jobs: Promise<unknown>[] = []
    if (taken !== null) {
      const content: Taken = { taken }
      const sealed = seal(keys.proposal.message, content)
      const notice = sealed && sendRequest(proposals, envelope(sealed, 0, pairing.expiresAt), this.#now())
      if (notice) jobs.push(relay.send(notice))
      jobs.push(relay.ack(readBox(toBase64Url(keys.answerMailbox), 0), [taken]))
    }
    jobs.push(relay.ack(readBox(proposals, 0), [pairing.proposal.id]))
    await Promise.allSettled(jobs)
  }

  /**
   * Checks the digits the person reads from their wallet. Right: the session
   * can be used. Wrong: WRONG_CODE, and after the third time the session ends.
   * No digits at all aren't a try, but bring them to the wallet again. If the
   * wallet says another one was connected, disconnect: that one isn't theirs.
   */
  async confirm(sessionId: string, digits: string): Promise<Session> {
    const { session, right, over } = await this.#document.update((state) => {
      const stored = state.sessions.find((s) => s.id === sessionId)
      if (!stored) throw notConnected()
      const { check } = stored
      if (!check) return { session: stored, right: true, over: false }
      const given = digits.replaceAll(/\s/g, '')
      const matches = given === check.code
      if (matches) {
        stored.check = null
        stored.ready = null
      } else if (given) {
        check.wrong++
      }
      return { session: stored, right: matches, over: check.wrong >= CHECK_TRIES }
    })
    if (right) return publicSession(session)
    if (!over) {
      await this.#postReady(session)
      throw new TrystError('WRONG_CODE', "Those aren't the digits the connected wallet shows", { retryable: true })
    }
    await this.disconnect(sessionId)
    throw new TrystError('WRONG_CODE', "Those aren't the digits the connected wallet shows, so it was disconnected. Make a new code")
  }

  // ── Sessions ───────────────────────────────────────────────────────────────

  /** The connected wallets, as last heard. */
  async sessions(): Promise<Session[]> {
    return this.#document.update((state) => state.sessions.map(publicSession))
  }

  /** Looks once for what the wallet did since. Before the digits are typed, it also brings them to the wallet again: changed account or chain, or disconnected (then it throws NOT_CONNECTED). */
  async refresh(sessionId: string): Promise<Session> {
    const session = await this.#session(sessionId)
    await this.#postReady(session)
    await this.#readOnce(session)
    return publicSession(await this.#session(sessionId))
  }

  /** Follows what the wallet does, until aborted or disconnected. For a page while someone looks at it; a command uses refresh(). */
  async listen(sessionId: string, { signal, onStatus }: { signal: AbortSignal; onStatus?: (status: RelayStatus) => void }): Promise<void> {
    const session = await this.#session(sessionId)
    for await (const { boxes, messages } of follow(this.#client(session.relay), () => this.#boxes(sessionId), { signal, onStatus })) await this.#take(sessionId, boxes, messages)
  }

  /**
   * Deletes every connection, code and request here, also when they can't be
   * read (STORAGE_ERROR). Wallets aren't told, and what became of an open
   * request can't be asked any more: use disconnect() when it works.
   */
  async forget(): Promise<void> {
    await this.#document.clear()
  }

  /** Ends a session here at once, and tells the wallet if the relay answers. */
  async disconnect(sessionId: string): Promise<{ walletTold: boolean }> {
    const now = this.#now()
    const ended = await this.#document.update((state) => {
      const session = state.sessions.find((s) => s.id === sessionId)
      if (!session) return null
      const goodbye = write(session, { type: 'disconnect' }, { now })
      endSession(state, sessionId, unknownOutcome('You disconnected before the wallet answered'))
      return { session, goodbye }
    })
    if (!ended) throw notConnected()
    try {
      await this.#post(ended.session, ended.goodbye)
      return { walletTold: true }
    } catch (error) {
      if (error instanceof RelayError) return { walletTold: false }
      throw error
    }
  }

  async #session(id: string): Promise<DappSession> {
    const session = await this.#document.update((state) => state.sessions.find((s) => s.id === id))
    if (!session) throw notConnected()
    return session
  }

  // ── Requests ───────────────────────────────────────────────────────────────

  /**
   * Asks the wallet, and waits for its answer. Aborting takes the request
   * back; if the person had already approved it, this returns the result
   * after all. An error with a `requestId` means the outcome isn't certain.
   */
  async request(sessionId: string, request: Request, options: WaitOptions = {}): Promise<string | null> {
    const { id } = await this.start(sessionId, request)
    return this.wait(id, options)
  }

  /** Sends a request and returns at once. `check` or `wait` gets the answer, from any process. `note` stays here: requests() gives it back. */
  async start(sessionId: string, { chain, method, params }: Request, { lifetimeMs = REQUEST_LIFETIME, note }: { lifetimeMs?: number; note?: string | undefined } = {}): Promise<{ id: string; expiresAt: number }> {
    const now = this.#now()
    const { session, request } = await this.#document.update((state) => {
      const stored = state.sessions.find((s) => s.id === sessionId)
      if (!stored) throw notConnected()
      if (stored.check) throw new TrystError('NOT_CONFIRMED', "Type the digits your wallet shows first, to be sure it's your wallet that's connected")
      const checked = checkRequest(stored, chain, method, params)
      const adds = checked.method === 'wallet_switchEthereumChain' || checked.method === 'wallet_addEthereumChain' ? Number(checked.params[0].chainId) : null
      const sent = write(stored, { type: 'request', chain, method, params: [...checked.params] }, { now, lifetime: lifetimeMs })
      const created: RequestState = { id: sent.id, session: sessionId, chain, method, note: note ?? null, adds, createdAt: now, expiresAt: sent.expiresAt, envelope: sent, shared: false, answer: null }
      state.requests.push(created)
      return { session: stored, request: created }
    })
    try {
      if (request.envelope) await this.#post(session, request.envelope)
    } catch (error) {
      if (!(error instanceof RelayError)) throw error
      // Forgotten only when it certainly never arrived. A refusal doesn't show that: a relay can refuse a request and still pass it on.
      const forgotten = await this.#document.update((state) => {
        if (error.maybeReceived || state.requests.some((r) => r.id === request.id && r.shared)) return false
        state.requests = state.requests.filter((r) => r.id !== request.id)
        return true
      })
      if (forgotten) throw error
      throw new TrystError(error.code, `${error.message}. The wallet may have got the request: check it before asking again`, { requestId: request.id, cause: error })
    }
    return { id: request.id, expiresAt: request.expiresAt }
  }

  /** Waits for a request's answer. See `request`. */
  async wait(requestId: string, { signal, timeoutMs, onStatus }: WaitOptions = {}): Promise<string | null> {
    const request = await this.#request(requestId)
    const finished = () => this.#answer(requestId)
    let answer = await finished()
    if (!answer) {
      onStatus?.({ type: 'waiting', expiresAt: request.expiresAt, requestId })
      const session = await this.#sessionOf(request)
      answer = await this.#wait({
        relay: this.#client(session.relay),
        boxes: () => this.#boxes(session.id),
        take: (boxes, messages) => this.#take(session.id, boxes, messages),
        again: () => this.#postAgain(session, requestId),
        finished,
        until: request.expiresAt + LAST_MOMENT,
        options: { signal, timeoutMs, onStatus },
      }).catch((error: unknown) => raise(aboutRequest(error, requestId)))
    }
    if (answer) return resultOf(answer, requestId)
    if (signal?.aborted) {
      const outcome = await this.cancel(requestId)
      if (outcome.state === 'answered') return outcome.result
      if (outcome.state === 'cancelled') throw new TrystError('CANCELLED', 'Cancelled: nothing was signed')
      throw new TrystError('STILL_WAITING', "The wallet hasn't confirmed the cancel, so the request may still be approved until it expires", { requestId })
    }
    if (this.#now() < request.expiresAt) throw new TrystError('STILL_WAITING', "The wallet hasn't answered yet", { requestId })
    throw new TrystError('REQUEST_EXPIRED', "The wallet didn't answer in time, so the request has expired", { requestId })
  }

  /** Looks once. Throws what the wallet refused it with. An answer can be fetched for a day after the request's expiry. */
  async check(requestId: string): Promise<Checked> {
    const request = await this.#request(requestId)
    if (!request.answer) {
      const session = await this.#document.update((state) => state.sessions.find((s) => s.id === request.session))
      if (session) {
        try {
          await this.#postAgain(session, requestId)
          await this.#readOnce(session)
        } catch (error) {
          throw aboutRequest(error, requestId)
        }
      }
    }
    const answer = await this.#answer(requestId)
    if (answer) return { state: 'answered', result: resultOf(answer, requestId) }
    return { state: this.#now() < request.expiresAt ? 'waiting' : 'expired' }
  }

  /** Takes a request back, and says whether that worked: the person may already have approved it. */
  async cancel(requestId: string): Promise<Cancelled> {
    const request = await this.#request(requestId)
    const finished = () => this.#answer(requestId)
    let answer = await finished()
    if (!answer) {
      const session = await this.#sessionOf(request)
      const now = this.#now()
      const message = await this.#document.update((state) => {
        const stored = state.sessions.find((s) => s.id === session.id)
        if (!stored) throw errorOf(unknownOutcome('The connection ended'), requestId)
        return write(stored, { type: 'cancel', request: requestId }, { now, lifetime: Math.max(1000, request.expiresAt - now) })
      })
      try {
        await this.#client(session.relay).send(sendRequest(session.outgoing.mailbox, message, now) ?? raise(new RelayError('RELAY_UNREACHABLE', 'The request has expired')), AbortSignal.timeout(CANCEL_WAIT))
        answer = await this.#wait({
          relay: this.#client(session.relay),
          boxes: () => this.#boxes(session.id),
          take: (boxes, messages) => this.#take(session.id, boxes, messages),
          finished,
          until: this.#now() + CANCEL_WAIT,
          options: {},
        })
      } catch (error) {
        if (!(error instanceof RelayError)) throw error
      }
    }
    if (!answer) return { state: 'unknown', expiresAt: request.expiresAt }
    if ('result' in answer) return { state: 'answered', result: answer.result }
    if (answer.code === 'CANCELLED' || answer.code === 'USER_REJECTED' || answer.code === 'REQUEST_EXPIRED') return { state: 'cancelled' }
    throw errorOf(answer, requestId)
  }

  /** Requests that are open or were answered lately, newest first. */
  async requests(): Promise<OpenRequest[]> {
    const now = this.#now()
    const all = await this.#document.update((state) => state.requests)
    return all
      .map(({ id, session, chain, method, note, createdAt, expiresAt, answer }): OpenRequest => ({
        id,
        session,
        chain,
        method,
        note,
        createdAt,
        expiresAt,
        state: answer ? 'answered' : now < expiresAt ? 'waiting' : 'expired',
        answer: answer && 'code' in answer ? { code: errorOf(answer, id).code, message: answer.message } : answer,
      }))
      .toSorted((a, b) => b.createdAt - a.createdAt)
  }

  /**
   * Sends a plan's transactions one by one: each is asked for once the one
   * before it is mined, since a swap can't even be simulated before its
   * approval is. Stops at the first that isn't done, with a StepError.
   */
  async sendSteps(sessionId: string, { chain, steps, mined, onStep }: Steps, options: WaitOptions = {}): Promise<string[]> {
    const hashes: string[] = []
    for (const [i, { transaction, note }] of steps.entries()) {
      const step = i + 1
      const of = steps.length
      try {
        if (options.signal?.aborted) throw new TrystError('CANCELLED', `Stopped before step ${step}`)
        const { id: requestId } = await this.start(sessionId, { chain, method: 'eth_sendTransaction', params: [transaction] }, { note })
        onStep?.({ step, of, requestId, state: 'asking' })
        const hash = await this.wait(requestId, options)
        if (hash === null) throw new TrystError('WALLET_ERROR', 'The wallet answered without a transaction hash')
        hashes.push(hash)
        onStep?.({ step, of, requestId, state: 'sent', hash })
        await mined(hash, step, options.signal)
        onStep?.({ step, of, requestId, state: 'mined', hash })
      } catch (cause) {
        throw new StepError(step, hashes, cause)
      }
    }
    return hashes
  }

  async #request(id: string): Promise<RequestState> {
    const request = await this.#document.update((state) => state.requests.find((r) => r.id === id))
    if (!request) throw new TrystError('NOT_FOUND', 'There is no such request here, or it was too long ago')
    return request
  }

  async #sessionOf(request: RequestState): Promise<DappSession> {
    const session = await this.#document.update((state) => state.sessions.find((s) => s.id === request.session))
    return session ?? raise(errorOf(unknownOutcome('The connection ended before the wallet answered'), request.id))
  }

  /** A request's answer, or undefined while there is none. A session that's gone can't bring one. */
  async #answer(id: string): Promise<Answer | undefined> {
    return this.#document.update((state) => {
      const request = state.requests.find((r) => r.id === id)
      if (request && !request.answer && !state.sessions.some((s) => s.id === request.session)) return unknownOutcome('The connection ended before the wallet answered')
      return request?.answer ?? undefined
    })
  }

  // ── Reading and writing ────────────────────────────────────────────────────

  /** Posts a message, trying three times: a short network failure shouldn't fail a command. */
  async #post(session: DappSession, message: Envelope): Promise<void> {
    let maybeReceived = false
    for (let failures = 1; ; failures++) {
      try {
        await post(this.#client(session.relay), session, message, this.#now())
        return
      } catch (error) {
        if (!(error instanceof RelayError)) throw error
        maybeReceived ||= error.maybeReceived
        if (!error.retryable || failures === 3) throw maybeReceived && !error.maybeReceived ? new RelayError('RELAY_UNREACHABLE', error.message, { retryable: error.retryable, cause: error }) : error
        await sleep(retryDelay(failures))
      }
    }
  }

  /** Posts an open request again, unchanged: the relay may have lost it. The wallet takes it once. */
  async #postAgain(session: DappSession, requestId: string): Promise<void> {
    const again = await this.#document.update((state) => {
      const request = state.requests.find((r) => r.id === requestId)
      if (!request?.envelope || request.answer) return null
      request.shared = true
      return request.envelope
    })
    if (again) await post(this.#client(session.relay), session, again, this.#now())
  }

  async #boxes(sessionId: string): Promise<ReadBox[]> {
    const session = await this.#document.update((state) => state.sessions.find((s) => s.id === sessionId))
    return session ? readBoxes(session, this.#now()).map(({ box }) => box) : []
  }

  async #readOnce(session: DappSession): Promise<void> {
    const boxes = await this.#boxes(session.id)
    if (boxes.length) await this.#take(session.id, boxes, await this.#client(session.relay).read(boxes, 'now'))
  }

  /** Stores what messages say, then deletes them from the relay. */
  async #take(sessionId: string, boxes: readonly ReadBox[], messages: readonly Delivered[]): Promise<void> {
    if (!messages.length) return
    const now = this.#now()
    const { events, relay } = await this.#document.update((state): { events: DappEvent[]; relay: string | null } => {
      const session = state.sessions.find((s) => s.id === sessionId)
      if (!session) return { events: [], relay: null }
      const periods = new Map(readBoxes(session, now).map(({ period, box }) => [box.readKey, period]))
      const { fresh } = take(session, messages, (box) => periods.get(boxes[box]?.readKey ?? '') ?? 0, now)
      return { events: fresh.flatMap(({ message }) => apply(state, session, message.n, message.content)), relay: session.relay }
    })
    for (const event of events) for (const listener of this.#listeners) listener(event)
    if (!relay) return
    const client = this.#client(relay)
    // A courtesy to the relay: what isn't deleted expires.
    await Promise.allSettled(
      boxes.map(async (box, i) => {
        const ids = messages.filter((m) => m.box === i).map((m) => m.id)
        if (ids.length) await client.ack(box, ids)
      }),
    )
  }

  /**
   * Follows mailboxes until `finished` has something, `until` passes, or the
   * options end it (then undefined). It checks the store as well, where another
   * command may put the answer.
   */
  async #wait<T>(input: {
    relay: RelayClient
    boxes: () => Promise<ReadBox[]>
    take: (boxes: readonly ReadBox[], messages: readonly Delivered[]) => Promise<void>
    again?: () => Promise<void>
    finished: () => Promise<T | undefined>
    until: number
    options: WaitOptions
  }): Promise<T | undefined> {
    const { finished, options } = input
    const stop = new AbortController()
    const left = Math.max(0, Math.min(input.until - this.#now(), options.timeoutMs ?? Infinity))
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(left), ...(options.signal ? [options.signal] : [])])
    const look = setInterval(() => {
      // A failure here comes back from the last look, below.
      finished().then((found) => found !== undefined && stop.abort(), () => stop.abort())
    }, STORE_CHECK)
    try {
      for await (const { boxes, messages } of follow(input.relay, input.boxes, { signal, onStatus: options.onStatus, onRound: input.again })) {
        await input.take(boxes, messages)
        if ((await finished()) !== undefined) break
      }
    } finally {
      clearInterval(look)
    }
    return finished()
  }
}

function raise(error: unknown): never {
  throw error
}

/** A relay's failure while a request is open: the error says which, since the wallet may still answer it. */
function aboutRequest(error: unknown, requestId: string): unknown {
  return error instanceof RelayError ? new TrystError(error.code, error.message, { requestId, retryable: error.retryable, cause: error }) : error
}

/** An answer as an error. One that leaves the outcome open says which request it's about, like every other uncertain error. */
function errorOf(answer: Answer, requestId: string): TrystError {
  if (!('code' in answer)) throw new Error('not an error')
  const code = isAnswerCode(answer.code) ? answer.code : 'OUTCOME_UNKNOWN'
  return new TrystError(code, answer.message, code === 'OUTCOME_UNKNOWN' ? { requestId } : {})
}

const ANSWER_CODES: ReadonlySet<string> = new Set<TrystErrorCode>(['USER_REJECTED', 'REQUEST_EXPIRED', 'CANCELLED', 'WRONG_ACCOUNT', 'WRONG_CHAIN', 'UNSUPPORTED_METHOD', 'INVALID_PARAMS', 'WALLET_ERROR', 'OUTCOME_UNKNOWN'])
const isAnswerCode = (code: string): code is TrystErrorCode => ANSWER_CODES.has(code)

function resultOf(answer: Answer, requestId: string): string | null {
  if ('result' in answer) return answer.result
  throw errorOf(answer, requestId)
}

/** Removes a session with its keys, and gives its open requests an answer. */
function endSession(state: State, id: string, answer: Answer): void {
  state.sessions = state.sessions.filter((s) => s.id !== id)
  for (const request of state.requests) {
    if (request.session !== id || request.answer) continue
    request.answer = answer
    request.envelope = null
  }
}

/** What one message from the wallet changes. */
function apply(state: State, session: DappSession, n: number, content: Content): DappEvent[] {
  switch (content.type) {
    case 'result':
    case 'error': {
      const request = state.requests.find((r) => r.id === content.request && r.session === session.id)
      if (!request || request.answer) return []
      request.envelope = null
      request.answer = content.type === 'result' ? { result: content.result } : { code: content.error.code, message: plainText(content.error.message) }
      if (content.type === 'result' && request.adds !== null && !session.chains.includes(request.adds)) session.chains.push(request.adds)
      return []
    }
    case 'accounts':
      // An older event that comes late must not undo a newer one.
      if (n <= session.lastEvent) return []
      session.lastEvent = n
      session.accounts = content.accounts
      return [{ type: 'accounts', session: session.id, accounts: content.accounts }]
    case 'chain':
      if (n <= session.lastEvent) return []
      session.lastEvent = n
      if (!session.chains.includes(content.chain)) session.chains.push(content.chain)
      return [{ type: 'chain', session: session.id, chain: content.chain }]
    case 'disconnect':
      // An honest wallet answers first. If there's no answer, it may have been held back.
      endSession(state, session.id, unknownOutcome('The wallet disconnected before its answer came'))
      return [{ type: 'disconnected', session: session.id }]
    // A dapp's own kinds: a wallet has no reason to send them.
    case 'ready':
    case 'request':
    case 'cancel':
      break
  }
  return []
}
