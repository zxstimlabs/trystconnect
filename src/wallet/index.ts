import { z } from 'zod'
import { knownBase64Url, toBase64Url } from '../core/bytes'
import { Envelope, envelope, newSession, post, readBox, readBoxes, sendRequest, SessionState, take, write } from '../core/channel'
import { ANSWER_LIFETIME, CLOCK_SKEW, MAX_SESSION_LIFETIME, PAIRING_LIFETIME, SESSION_LIFETIME } from '../core/constants'
import { Document } from '../core/document'
import { TrystError, WIRE_ERROR_CODES } from '../core/errors'
import { checkCode, checkCommitment, newKeyPair, pairingKeys, sessionKeys, transcript } from '../core/keys'
import { type Content, DappInfo, type PairingAnswer, Proposal, siteOrigin, Taken, type WireError } from '../core/messages'
import { checkRequest, type WalletRequest } from '../core/methods'
import { plainText } from '../core/plain-text'
import { type Fetch, follow, RelayClient, RelayError, type RelayStatus, retryDelay, sleep } from '../core/relay-client'
import { open as unseal, seal } from '../core/seal'
import type { Store } from '../core/store'
import { type PairingCode, parsePairing, relayUrl } from '../core/uri'
import { bytesText, Cursor, type Delivered, type ReadBox } from '../core/wire'

export { TrystError } from '../core/errors'
export type { DappInfo } from '../core/messages'
export { parseTypedData, type TransactionParams, type TypedData, type WalletRequest } from '../core/methods'
export { plainLines, plainText } from '../core/plain-text'
export { memoryStore, type Store } from '../core/store'

/** Requests one dapp may have waiting for the person at once. */
const MAX_WAITING = 16
/** How much one dapp's answers may take up here. They're kept for a day after the request, in case it asks again: about 380 small ones. Past that, its requests are ignored. */
const MAX_KEPT = 2 * 1024 * 1024
/** The longest message in an answer: with this it always fits the smallest size, so its length can't show that something failed. */
const LONGEST_MESSAGE = 300
/** Changes to a session that wait for its relay. Past that, the oldest are dropped: the newest says it all. */
const MAX_UNSENT = 16
/** How long after its code's expiry a session stays while the dapp hasn't said it took this wallet's answer. */
const LAST_WORD = 60_000

/** How long to leave a relay alone after it refused to be read. */
const REFUSED_RETRY = 60_000
/** Connections one wallet may have: a read covers up to three days' mailboxes for each, and 64 in all. */
const MAX_SESSIONS = 20

const WalletSession = SessionState.extend({
  dapp: DappInfo,
  /** Our answer to the pairing, to send again until the dapp says it took it. Null once it has. */
  answer: z
    .object({
      relay: z.string(),
      mailbox: z.string(),
      envelope: Envelope,
      /** Where the dapp leaves word of which answer it took: the proposal's mailbox, its message key, and how far we've read. */
      notices: z.object({ mailbox: z.string(), key: z.string(), cursor: Cursor.optional() }),
      /** The key for the digits, and the hash of the value they need. */
      check: z.object({ key: bytesText(32), commitment: bytesText(32) }),
    })
    .nullable(),
  /** Changes the dapp hasn't been told, because the relay didn't answer. */
  unsent: z.array(Envelope),
  /** The digits to show, once the dapp has taken our answer, until it asks for something: then they've been typed. */
  digits: z.string().nullable(),
})
type WalletSession = z.infer<typeof WalletSession>

const RequestState = z.object({
  id: z.string(),
  session: z.string(),
  chain: z.int(),
  method: z.string(),
  params: z.array(z.unknown()),
  /** Its body's size on the relay: the answer takes the same. */
  size: z.int(),
  expiresAt: z.number(),
  /** waiting for the person; approved, and being signed or sent; or done, with a reply. */
  state: z.enum(['waiting', 'approved', 'done']),
  reply: Envelope.nullable(),
  /** Whether the relay has the reply. */
  delivered: z.boolean(),
})
type RequestState = z.infer<typeof RequestState>

const State = z.object({
  version: z.literal(1),
  /** Codes this wallet has answered, until they expire: each is good for one answer. */
  used: z.array(z.object({ key: z.string(), expiresAt: z.number() })),
  sessions: z.array(WalletSession),
  requests: z.array(RequestState),
})
type State = z.infer<typeof State>

/** A dapp asking to connect. Show `dapp` as a claim: nothing about it is proven. */
export type PairingRequest = {
  dapp: DappInfo
  chains: number[]
  expiresAt: number
  relay: string
  /** For approve() and reject(). */
  readonly pairing: { code: PairingCode; proposalId: string; proposalBody: string; commitment: string }
}
export type Session = {
  id: string
  dapp: DappInfo
  accounts: string[]
  chains: number[]
  relay: string
  createdAt: number
  expiresAt: number
  /** Whether the dapp said it took this wallet's answer. Until then, don't say it's connected: another wallet may have been. */
  confirmed: boolean
  /** The digits to show the person, for them to type into the dapp. Null before the dapp's word, and once they've been typed. */
  digits: string | null
}
export type WaitingRequest = { id: string; session: Session; chain: number; request: WalletRequest; expiresAt: number }

export type WalletEvent =
  /** The dapp took this wallet's answer: show the session's digits. */
  | { type: 'connected'; session: Session }
  /** It didn't: it took another wallet's, or never said. The session is gone. */
  | { type: 'not-connected'; session: Session; reason: 'another-wallet' | 'no-answer' }
  | { type: 'request'; request: WaitingRequest }
  /** A waiting request is gone: take its prompt away. */
  | { type: 'withdrawn'; requestId: string; reason: 'cancelled' | 'expired' | 'disconnected' }
  | { type: 'disconnected'; session: Session }

export type Approval = {
  /** Only what the person picked. */
  accounts: readonly string[]
  /** Some or all of the chains asked for. All, when left out. */
  chains?: readonly number[]
  lifetimeMs?: number
  /** Moves the session to a relay the wallet prefers. */
  relay?: string
}

/** What a wallet should say about who's asking (docs/origin.md). */
export function describeDapp(dapp: DappInfo): { title: string; claim: string; status: 'Not verified'; warning: string } {
  if (dapp.kind === 'site') {
    return { title: new URL(dapp.origin).host, claim: `It calls itself "${dapp.name}"`, status: 'Not verified', warning: 'Nothing proves this comes from that site. Go on only if you started this.' }
  }
  return {
    title: `A program calling itself "${dapp.name}"`,
    claim: "It isn't a website, so there is nothing to check",
    status: 'Not verified',
    warning: 'Any program can use any name. Go on only if you started this.',
  }
}

const publicSession = ({ id, dapp, accounts, chains, relay, createdAt, expiresAt, answer, digits }: WalletSession): Session => ({ id, dapp, accounts, chains, relay, createdAt, expiresAt, confirmed: answer === null, digits })

const cleanInfo = (dapp: DappInfo): DappInfo =>
  dapp.kind === 'site' ? { kind: 'site', name: plainText(dapp.name), origin: siteOrigin(dapp.origin) ?? '' } : { kind: 'program', name: plainText(dapp.name) }

export type TrystWalletOptions = {
  store: Store
  fetch?: Fetch | undefined
  /** For tests: the clock, in milliseconds. */
  now?: () => number
}

/**
 * The wallet's side: answers pairings, brings requests, and sends back what
 * the wallet signed. It never sees a key: `approve` calls the wallet's own
 * code to sign. Use one instance per store at a time.
 */
export class TrystWallet {
  readonly #document: Document<State>
  readonly #fetch: Fetch | undefined
  readonly #now: () => number
  /** Approved requests this process is working on. One that's approved but not here was cut off. */
  readonly #working = new Set<string>()
  /** Restarts listen() when sessions come or go. */
  #changed = new AbortController()

  constructor({ store, fetch: fetcher, now = Date.now }: TrystWalletOptions) {
    this.#fetch = fetcher
    this.#now = now
    this.#document = new Document<State>(
      store,
      State,
      () => ({ version: 1, used: [], sessions: [], requests: [] }),
      (state) => {
        const at = now()
        state.used = state.used.filter((u) => u.expiresAt > at)
        state.sessions = state.sessions.filter((s) => s.expiresAt > at)
        state.requests = state.requests.filter((r) => r.expiresAt + ANSWER_LIFETIME > at)
      },
    )
  }

  #client(url: string): RelayClient {
    return new RelayClient(url, this.#fetch)
  }

  // ── Pairing ────────────────────────────────────────────────────────────────

  /** Reads a scanned code or link and fetches what the dapp asks for. Tells the dapp nothing. */
  async open(text: string): Promise<PairingRequest> {
    const code = parsePairing(text)
    await this.#checkUnused(code)
    const { proposal } = pairingKeys(code.dappPublic)
    const messages = await this.#client(code.relay).read([readBox(toBase64Url(proposal.mailbox), 0)], 'now')
    const opened = messages.map(({ id, body }) => ({ id, body, value: unseal(proposal.message, { id: knownBase64Url(id), body: knownBase64Url(body) }) }))
    if (opened.some(({ value }) => Taken.safeParse(value).success)) throw new TrystError('PAIRING_USED', 'Another wallet has already answered this code. Ask for a new one')
    for (const { id, body, value } of opened) {
      const found = Proposal.safeParse(value).data
      if (found) return { dapp: cleanInfo(found.dapp), chains: found.chains, expiresAt: code.expiresAt, relay: code.relay, pairing: { code, proposalId: id, proposalBody: body, commitment: found.check } }
    }
    throw new TrystError('PAIRING_NOT_FOUND', 'This code has been used or cancelled. Ask for a new one')
  }

  async #checkUnused(code: PairingCode): Promise<void> {
    const now = this.#now()
    if (now >= code.expiresAt) throw new TrystError('PAIRING_EXPIRED', 'This code has expired. Ask for a new one')
    // An honest dapp never makes one like this. Someone collecting answers would, to try one against many of a dapp's codes.
    if (code.expiresAt > now + PAIRING_LIFETIME + CLOCK_SKEW) throw new TrystError('PAIRING_INVALID', "This code lasts longer than a code may, or one of the two clocks is wrong")
    const used = await this.#document.update((state) => state.used.some((u) => u.key === toBase64Url(code.dappPublic)))
    if (used) throw new TrystError('PAIRING_USED', 'This wallet has already answered this code. Ask for a new one')
  }

  /**
   * Answers yes: shares the accounts, and only with whoever made the code. It
   * isn't connected yet: the dapp may have taken another wallet's answer. A
   * `connected` or `not-connected` event says which.
   */
  async approve(request: PairingRequest, { accounts, chains = request.chains, lifetimeMs = SESSION_LIFETIME, relay = request.relay }: Approval): Promise<Session> {
    if (!accounts.length || !chains.length || chains.some((chain) => !request.chains.includes(chain))) throw new TrystError('INVALID_PARAMS', 'Share at least one account, and only chains the dapp asked for')
    const url = relayUrl(relay)
    if (!url) throw new TrystError('INVALID_PARAMS', 'A relay has to be an https address, or http on this computer')
    const expiresAt = Math.floor((this.#now() + Math.min(lifetimeMs, MAX_SESSION_LIFETIME)) / 1000)
    const session = await this.#answer(request, { ok: true, accounts: [...accounts], chains: [...chains], expiresAt, ...(url === request.relay ? {} : { relay: url }) })
    if (!session) throw new Error('an approval makes a session')
    this.#restart()
    return publicSession(session)
  }

  /** Says no. The dapp learns that, and nothing else. */
  async reject(request: PairingRequest): Promise<void> {
    await this.#answer(request, { ok: false })
  }

  async #answer(request: PairingRequest, content: PairingAnswer): Promise<WalletSession | null> {
    const { code, proposalId, proposalBody, commitment } = request.pairing
    await this.#checkUnused(code)
    const now = this.#now()
    const own = newKeyPair()
    const hash = transcript({ code: code.code, proposalId: knownBase64Url(proposalId), proposalBody: knownBase64Url(proposalBody), walletPublic: own.public })
    const keys = sessionKeys(own.secret, code.dappPublic, hash)
    const sealed = seal(keys.answer, content, { prefix: own.public })
    if (!sealed) throw new TrystError('INVALID_PARAMS', 'Too many accounts to share')
    const pairing = pairingKeys(code.dappPublic)
    const answer = {
      relay: code.relay,
      mailbox: toBase64Url(pairing.answerMailbox),
      envelope: envelope(sealed, 0, code.expiresAt),
      notices: { mailbox: toBase64Url(pairing.proposal.mailbox), key: toBase64Url(pairing.proposal.message) },
      check: { key: toBase64Url(keys.check), commitment },
    }
    const session: WalletSession | null = content.ok
      ? { ...newSession('wallet', keys, { relay: content.relay ?? code.relay, accounts: content.accounts, chains: content.chains, createdAt: now, expiresAt: content.expiresAt * 1000 }), dapp: request.dapp, answer, unsent: [], digits: null }
      : null
    const key = toBase64Url(code.dappPublic)
    await this.#document.update((state) => {
      if (state.used.some((u) => u.key === key)) throw new TrystError('PAIRING_USED', 'This wallet has already answered this code. Ask for a new one')
      if (session && state.sessions.length >= MAX_SESSIONS) throw new TrystError('INVALID_PARAMS', `This wallet has ${MAX_SESSIONS} connections, the most it can have. Disconnect one first`)
      state.used.push({ key, expiresAt: code.expiresAt })
      if (session) state.sessions.push(session)
    })
    try {
      await this.#tryHard(async () => {
        const sent = sendRequest(answer.mailbox, answer.envelope, this.#now())
        if (!sent) throw new TrystError('PAIRING_EXPIRED', 'This code has expired. Ask for a new one')
        await this.#client(code.relay).send(sent)
      })
    } catch (error) {
      // If it certainly didn't arrive, the code can be answered again.
      await this.#document.update((state) => {
        state.sessions = state.sessions.filter((s) => s.id !== session?.id)
        if (error instanceof RelayError && !error.maybeReceived) state.used = state.used.filter((u) => u.key !== key)
      })
      throw error
    }
    return session
  }

  /** Runs something three times at most, while the relay fails. */
  async #tryHard(run: () => Promise<void>): Promise<void> {
    for (let failures = 1; ; failures++) {
      try {
        await run()
        return
      } catch (error) {
        if (!(error instanceof RelayError) || !error.retryable || failures === 3) throw error
        await sleep(retryDelay(failures))
      }
    }
  }

  // ── Sessions ───────────────────────────────────────────────────────────────

  async sessions(): Promise<Session[]> {
    return this.#document.update((state) => state.sessions.map(publicSession))
  }

  /**
   * Ends a session here at once: nothing it sends is taken any more. The dapp
   * first gets the answers it hasn't had: a no for what was waiting, and
   * "unknown" for what's being signed right now.
   */
  async disconnect(sessionId: string): Promise<{ dappTold: boolean }> {
    const { session, last } = await this.#document.update((state) => {
      const now = this.#now()
      const found = find(state, sessionId)
      for (const request of state.requests.filter((r) => r.session === sessionId)) {
        if (request.state === 'waiting') finish(found, request, failure(request.id, { code: 'USER_REJECTED', message: 'The wallet disconnected without approving this' }), now)
        if (request.state === 'approved') finish(found, request, failure(request.id, { code: 'OUTCOME_UNKNOWN', message: 'The wallet disconnected while it was signing or sending this. Check the account before asking again' }), now)
      }
      const answers = state.requests.flatMap((r) => (r.session === sessionId && r.reply && !r.delivered ? [r.reply] : []))
      const goodbye = write(found, { type: 'disconnect' }, { now })
      endSession(state, sessionId)
      return { session: found, last: [...answers, goodbye] }
    })
    this.#restart()
    for (const message of last) if (!(await this.#deliver(session, message))) return { dappTold: false }
    return { dappTold: true }
  }

  /** Shares other accounts from now on, and tells the dapp. */
  async shareAccounts(sessionId: string, accounts: readonly string[]): Promise<void> {
    if (!accounts.length) throw new TrystError('INVALID_PARAMS', 'Share at least one account, or disconnect')
    await this.#event(sessionId, { type: 'accounts', accounts: [...accounts] }, (session) => (session.accounts = [...accounts]))
  }

  /** Suggests another chain to the dapp, adding it to the session if it's new. */
  async changeChain(sessionId: string, chain: number): Promise<void> {
    await this.#event(sessionId, { type: 'chain', chain }, (session) => {
      if (!session.chains.includes(chain)) session.chains.push(chain)
    })
  }

  /** Stores a change with the message about it: if the relay is down, it goes out later. */
  async #event(sessionId: string, content: Content, change: (session: WalletSession) => void): Promise<void> {
    const relay = await this.#document.update((state) => {
      const session = find(state, sessionId)
      change(session)
      session.unsent = [...session.unsent, write(session, content, { now: this.#now() })].slice(-MAX_UNSENT)
      return session.relay
    })
    await this.#flush(relay)
  }

  /** Posts a message. False when the relay can't be reached. */
  async #deliver(session: WalletSession, message: Envelope): Promise<boolean> {
    try {
      await this.#tryHard(() => post(this.#client(session.relay), session, message, this.#now()))
      return true
    } catch (error) {
      if (error instanceof RelayError) return false
      throw error
    }
  }

  // ── Requests ───────────────────────────────────────────────────────────────

  /** Requests waiting for the person, oldest first. */
  async requests(): Promise<WaitingRequest[]> {
    return this.#document.update((state) => state.requests.filter((r) => r.state === 'waiting' && r.expiresAt > this.#now()).flatMap((r) => waiting(state, r) ?? []))
  }

  /**
   * The person approved: runs `sign`, which signs or sends and returns the
   * signature or hash (null for a chain), and sends that back. It's marked as
   * approved first, so whatever happens it never runs twice. Throws, without
   * running it, when the request has expired or was cancelled meanwhile.
   *
   * If `sign` fails and the transaction certainly wasn't sent, it should throw
   * a TrystError with WALLET_ERROR, whose message goes to the dapp. Any other
   * error stays here, since it may name the wallet's RPC. While sending, it
   * tells the dapp OUTCOME_UNKNOWN: a broadcast that timed out may be out.
   */
  async approveRequest(requestId: string, sign: (request: WaitingRequest) => Promise<string | null>): Promise<string | null> {
    const request = await this.#document.update((state) => {
      const stored = state.requests.find((r) => r.id === requestId)
      if (stored && stored.state !== 'waiting') throw new TrystError(stored.state === 'done' ? 'CANCELLED' : 'NOT_FOUND', 'This request has already been answered, or the dapp cancelled it')
      const found = stored && waiting(state, stored)
      if (!stored || !found) throw new TrystError('NOT_FOUND', 'This request is gone: the dapp cancelled it or disconnected')
      if (stored.expiresAt <= this.#now()) throw new TrystError('REQUEST_EXPIRED', 'This request has expired. The dapp has to ask again')
      stored.state = 'approved'
      this.#working.add(requestId)
      return found
    })
    try {
      const outcome = await sign(request).then(
        (result) => ({ result }),
        (error: unknown) => ({ error }),
      )
      // If storing the answer fails, the request stays approved, and #overdue says "unknown": it was done, so it mustn't say it wasn't.
      if ('error' in outcome) {
        await this.#reply(requestId, 'approved', failure(requestId, signingError(outcome.error, request.request.method === 'eth_sendTransaction')))
        throw outcome.error
      }
      await this.#reply(requestId, 'approved', { type: 'result', request: requestId, result: outcome.result })
      return outcome.result
    } finally {
      this.#working.delete(requestId)
    }
  }

  /** The person said no. Throws when it's too late for that: they had approved it, or it's gone. */
  async rejectRequest(requestId: string): Promise<void> {
    const answered = await this.#reply(requestId, 'waiting', failure(requestId, { code: 'USER_REJECTED', message: 'The request was rejected in the wallet' }))
    if (!answered) throw new TrystError('NOT_FOUND', "This request can't be rejected any more: it was approved or answered before, or it's gone")
  }

  /** Gives a request in this state its one answer, and stores it before sending it: if the relay is down, it goes out later. False when it isn't in this state. */
  async #reply(requestId: string, from: 'waiting' | 'approved', content: Content): Promise<boolean> {
    const session = await this.#document.update((state) => {
      const request = state.requests.find((r) => r.id === requestId)
      const found = state.sessions.find((s) => s.id === request?.session)
      if (!found || request?.state !== from) return null
      if (content.type === 'result') addChain(found, request)
      finish(found, request, content, this.#now())
      return found
    })
    if (session) await this.#flush(session.relay)
    return session !== null
  }

  /** Sends what the relay doesn't have yet: answers to requests and to pairings, and changes. Stops when the relay doesn't answer. */
  async #flush(relay: string): Promise<void> {
    const now = this.#now()
    const { replies, answers, changes } = await this.#document.update((state) => ({
      changes: state.sessions.filter((s) => s.relay === relay).flatMap((session) => session.unsent.map((message) => ({ session, message }))),
      replies: state.requests.flatMap((r) => {
        const session = state.sessions.find((s) => s.id === r.session && s.relay === relay)
        return session && r.reply && !r.delivered ? [{ id: r.id, session, reply: r.reply }] : []
      }),
      // On the pairing's relay, which may not be the session's.
      answers: state.sessions.flatMap((s) => (s.answer?.relay === relay ? [s.answer] : [])),
    }))
    for (const { id, session, reply } of replies) {
      if (!(await this.#deliver(session, reply))) return
      await this.#document.update((state) => {
        const request = state.requests.find((r) => r.id === id)
        if (request) request.delivered = true
      })
    }
    for (const { session, message } of changes) {
      if (!(await this.#deliver(session, message))) return
      await this.#document.update((state) => {
        const stored = state.sessions.find((s) => s.id === session.id)
        if (stored) stored.unsent = stored.unsent.filter((e) => e.id !== message.id)
      })
    }
    for (const answer of answers) {
      const sent = sendRequest(answer.mailbox, answer.envelope, now)
      if (sent) await this.#client(answer.relay).send(sent).catch(ignoreRelay)
    }
  }

  // ── Listening ──────────────────────────────────────────────────────────────

  /** Looks once, on every session's relay: what a phone does after a push. Throws only if no relay answers. */
  async poll(): Promise<WalletEvent[]> {
    // The answers this makes go out below, with each relay's others.
    const { events } = await this.#overdue()
    const failures: RelayError[] = []
    const relays = await this.#relays()
    // At once: a slow relay, which one dapp picked, mustn't hold up the others.
    await Promise.all(
      relays.map(async (relay) => {
        try {
          const boxes = await this.#boxes(relay)
          await this.#take(relay, boxes, boxes.length ? await this.#client(relay).read(boxes, 'now') : [], (found) => events.push(...found))
          await this.#flush(relay)
        } catch (error) {
          if (!(error instanceof RelayError)) throw error
          failures.push(error)
        }
      }),
    )
    if (relays.length && failures.length === relays.length && failures[0]) throw failures[0]
    return events
  }

  /** Brings events as they come, until aborted. For while the wallet is open. */
  async listen({ signal, onEvent, onStatus }: { signal: AbortSignal; onEvent: (event: WalletEvent) => void; onStatus?: ((status: RelayStatus) => void) | undefined }): Promise<void> {
    const tell = (events: readonly WalletEvent[]) => events.forEach(onEvent)
    const answerOverdue = async () => {
      const { events, relays } = await this.#overdue()
      tell(events)
      await Promise.all(relays.map((relay) => this.#flush(relay)))
    }
    const clock = setInterval(() => void answerOverdue(), 1000)
    try {
      while (!signal.aborted) {
        const changed = this.#changed.signal
        const round = AbortSignal.any([signal, changed])
        const relays = await this.#relays()
        tell((await this.#overdue()).events)
        await Promise.all([
          // With no sessions there's nothing to follow until one comes.
          ...(relays.length ? [] : [aborted(round)]),
          ...relays.map((relay) => this.#listenTo(relay, round, tell, onStatus)),
        ])
      }
    } finally {
      clearInterval(clock)
    }
  }

  /** Follows one relay until the round ends. A relay that refuses is asked again a minute later: it mustn't stop the others. */
  async #listenTo(relay: string, round: AbortSignal, tell: (events: readonly WalletEvent[]) => void, onStatus: ((status: RelayStatus) => void) | undefined): Promise<void> {
    const again = () => this.#flush(relay)
    while (!round.aborted) {
      try {
        await again()
        for await (const { boxes, messages } of follow(this.#client(relay), () => this.#boxes(relay), { signal: round, onStatus, onRound: again })) await this.#take(relay, boxes, messages, tell)
        // Its last session ended, or the round did.
        await aborted(round)
      } catch (error) {
        if (!(error instanceof RelayError)) throw error
        onStatus?.({ type: 'relay-lost', error })
        await sleep(REFUSED_RETRY, round)
      }
    }
  }

  #restart(): void {
    const old = this.#changed
    this.#changed = new AbortController()
    old.abort()
  }

  async #relays(): Promise<string[]> {
    return this.#document.update((state) => [...new Set(state.sessions.flatMap((s) => (s.answer ? [s.relay, s.answer.relay] : [s.relay])))])
  }

  async #boxes(relay: string): Promise<ReadBox[]> {
    return this.#document.update((state) =>
      state.sessions.flatMap((s) => [
        ...(s.relay === relay ? readBoxes(s, this.#now()).map(({ box }) => box) : []),
        // Until the dapp's word, also where it says whose answer it took.
        ...(s.answer?.relay === relay ? [noticeBox(s.answer)] : []),
      ]),
    )
  }

  /** Stores answers to requests whose time ran out, and to approved ones that a restart cut off. Returns the relays to send them to. */
  async #overdue(): Promise<{ events: WalletEvent[]; relays: string[] }> {
    const now = this.#now()
    const { events, relays } = await this.#document.update((state) => {
      const found: WalletEvent[] = []
      const touched = new Set<string>()
      for (const session of state.sessions.filter((s) => s.answer && s.answer.envelope.expiresAt + LAST_WORD <= now)) {
        endSession(state, session.id)
        found.push({ type: 'not-connected', session: publicSession(session), reason: 'no-answer' })
      }
      for (const request of state.requests) {
        const session = state.sessions.find((s) => s.id === request.session)
        if (!session || request.state === 'done') continue
        if (request.state === 'waiting' && request.expiresAt <= now) {
          finish(session, request, failure(request.id, { code: 'REQUEST_EXPIRED', message: 'The request expired before anyone approved it' }), now)
          found.push({ type: 'withdrawn', requestId: request.id, reason: 'expired' })
          touched.add(session.relay)
        } else if (request.state === 'approved' && !this.#working.has(request.id)) {
          finish(session, request, failure(request.id, { code: 'OUTCOME_UNKNOWN', message: 'The wallet stopped after the request was approved, so it may have been sent. Check the account before asking again' }), now)
          touched.add(session.relay)
        }
      }
      return { events: found, relays: touched }
    })
    if (events.some((e) => e.type === 'not-connected')) this.#restart()
    return { events, relays: [...relays] }
  }

  /** Stores what messages say and tells the wallet, and only then answers what needs no person and deletes them from the relay: a slow relay mustn't keep a prompt from showing, or from going away. */
  async #take(relay: string, boxes: readonly ReadBox[], messages: readonly Delivered[], tell: (events: readonly WalletEvent[]) => void): Promise<void> {
    if (!messages.length) return
    const now = this.#now()
    const { events, ended, own } = await this.#document.update((state) => {
      const found: WalletEvent[] = []
      const before = state.sessions.length
      const sessionBoxes = new Set(state.sessions.filter((s) => s.relay === relay).flatMap((s) => readBoxes(s, now).map(({ box }) => box.readKey)))
      for (const session of state.sessions.filter((s) => s.answer?.relay === relay)) {
        if (!session.answer) continue
        const { readKey } = noticeBox(session.answer)
        for (const { box, id, body, cursor } of messages) {
          if (boxes[box]?.readKey !== readKey) continue
          session.answer.notices.cursor = cursor
          const notice = Taken.safeParse(unseal(knownBase64Url(session.answer.notices.key), { id: knownBase64Url(id), body: knownBase64Url(body) })).data
          if (!notice || notice.taken === session.answer.envelope.id) continue
          endSession(state, session.id)
          found.push({ type: 'not-connected', session: publicSession(session), reason: 'another-wallet' })
          break
        }
      }
      for (const session of state.sessions.filter((s) => s.relay === relay)) {
        const periods = new Map(readBoxes(session, now).map(({ period, box }) => [box.readKey, period]))
        const mine = messages.filter((m) => periods.has(boxes[m.box]?.readKey ?? ''))
        if (!mine.length) continue
        const { fresh, repeated } = take(session, mine, (box) => periods.get(boxes[box]?.readKey ?? '') ?? 0, now)
        // The dapp is asking again, so our answer may be lost: send the same one.
        for (const request of state.requests) if (repeated.has(request.id) && request.reply) request.delivered = false
        for (const { id, size, message } of fresh) {
          try {
            found.push(...apply(state, session, { id, size, expiresAt: message.expiresAt * 1000 }, message.content, now))
          } catch {
            // It's marked as taken, so it can't come back. A message that breaks something mustn't keep every other dapp's from arriving.
          }
        }
      }
      return { events: found, ended: state.sessions.length !== before, own: sessionBoxes }
    })
    tell(events)
    const client = this.#client(relay)
    await this.#flush(relay)
    // A courtesy to the relay: what isn't deleted expires.
    await Promise.allSettled(
      boxes.map(async (box, i) => {
        // Only from our sessions. The proposal's mailbox is shared: another wallet with the code still has to read there that it wasn't chosen.
        const ids = own.has(box.readKey) ? messages.filter((m) => m.box === i).map((m) => m.id) : []
        if (ids.length) await client.ack(box, ids)
      }),
    )
    if (ended) this.#restart()
  }
}

function ignoreRelay(error: unknown): void {
  if (!(error instanceof RelayError)) throw error
}

const noticeBox = ({ notices }: NonNullable<WalletSession['answer']>): ReadBox => readBox(notices.mailbox, 0, notices.cursor)

const aborted = (signal: AbortSignal) => new Promise<void>((resolve) => (signal.aborted ? resolve() : signal.addEventListener('abort', () => resolve(), { once: true })))

const failure = (request: string, { code, message }: WireError): Content => ({ type: 'error', request, error: { code, message: message.slice(0, LONGEST_MESSAGE) } })

function find(state: State, sessionId: string): WalletSession {
  const session = state.sessions.find((s) => s.id === sessionId)
  if (!session) throw new TrystError('NOT_CONNECTED', 'There is no such connection')
  return session
}

/** A chain the person agreed to joins the session. */
function addChain(session: WalletSession, request: RequestState): void {
  const checked = checkRequest(session, request.chain, request.method, request.params)
  if (checked.method !== 'wallet_switchEthereumChain' && checked.method !== 'wallet_addEthereumChain') return
  const chain = Number(checked.params[0].chainId)
  if (!session.chains.includes(chain)) session.chains.push(chain)
}

/** Gives a request its one answer, padded to the request's own size. What it asked for isn't needed any more. */
function finish(session: WalletSession, request: RequestState, content: Content, now: number): void {
  request.reply = write(session, content, { now, size: request.size })
  request.state = 'done'
  request.params = []
  request.delivered = false
}

const keptFor = (state: State, sessionId: string) => state.requests.reduce((sum, r) => (r.session === sessionId ? sum + (r.reply?.body.length ?? 0) : sum), 0)

/** A stored request as the wallet shows it, or null when its session is gone or no longer covers it. */
function waiting(state: State, request: RequestState): WaitingRequest | null {
  const session = state.sessions.find((s) => s.id === request.session)
  if (!session) return null
  try {
    return { id: request.id, session: publicSession(session), chain: request.chain, request: checkRequest(session, request.chain, request.method, request.params), expiresAt: request.expiresAt }
  } catch {
    return null
  }
}

function endSession(state: State, id: string): string[] {
  const dropped = state.requests.filter((r) => r.session === id && r.state === 'waiting').map((r) => r.id)
  state.sessions = state.sessions.filter((s) => s.id !== id)
  state.requests = state.requests.filter((r) => r.session !== id)
  return dropped
}

/** What one message from the dapp changes. */
function apply(state: State, session: WalletSession, about: { id: string; size: number; expiresAt: number }, content: Content, now: number): WalletEvent[] {
  const events: WalletEvent[] = []
  // Until `ready` shows it's the dapp whose proposal we answered, nothing else counts. A dapp can't get here honestly: it needs our digits first.
  if (session.answer && content.type !== 'ready' && content.type !== 'disconnect') return events
  // A message before this one ended the session.
  if (!state.sessions.includes(session)) return events
  if ((content.type === 'request' || content.type === 'cancel') && keptFor(state, session.id) > MAX_KEPT) return events
  switch (content.type) {
    case 'request': {
      // The dapp only asks once the person has typed them.
      session.digits = null
      // A cancel that overtook its request has already answered it.
      if (state.requests.some((r) => r.id === about.id)) break
      const { chain, method, params } = content
      const request: RequestState = { ...about, session: session.id, chain, method, params: [], state: 'waiting', reply: null, delivered: false }
      const refuse = (error: WireError) => finish(session, request, failure(request.id, error), now)
      const queued = state.requests.filter((r) => r.session === session.id && r.state === 'waiting').length
      try {
        // Only what was checked is kept: nothing the wallet doesn't know, however much of it.
        request.params = [...checkRequest(session, chain, method, params).params]
        if (queued >= MAX_WAITING) refuse({ code: 'WALLET_ERROR', message: 'Too many requests are waiting in the wallet' })
      } catch (error) {
        if (!(error instanceof TrystError)) throw error
        refuse({ code: wireCode(error), message: error.message })
      }
      state.requests.push(request)
      const shown = request.state === 'waiting' ? waiting(state, request) : null
      if (shown) events.push({ type: 'request', request: shown })
      break
    }
    case 'cancel': {
      const cancelled = failure(content.request, { code: 'CANCELLED', message: 'The dapp took the request back' })
      const request = state.requests.find((r) => r.id === content.request)
      if (!request) {
        const stub: RequestState = { id: content.request, session: session.id, chain: session.chains[0] ?? 1, method: '', params: [], size: about.size, expiresAt: about.expiresAt, state: 'waiting', reply: null, delivered: false }
        finish(session, stub, cancelled, now)
        state.requests.push(stub)
      } else if (request.session === session.id && request.state === 'waiting') {
        finish(session, request, cancelled, now)
        events.push({ type: 'withdrawn', requestId: request.id, reason: 'cancelled' })
      }
      // Too late for one that's approved: its own answer says what happened.
      break
    }
    case 'disconnect':
      for (const requestId of endSession(state, session.id)) events.push({ type: 'withdrawn', requestId, reason: 'disconnected' })
      events.push({ type: 'disconnected', session: publicSession(session) })
      break
    case 'ready':
      if (!session.answer || toBase64Url(checkCommitment(knownBase64Url(content.check))) !== session.answer.check.commitment) break
      session.digits = checkCode(knownBase64Url(session.answer.check.key), knownBase64Url(content.check))
      session.answer = null
      events.push({ type: 'connected', session: publicSession(session) })
      break
    // A wallet's own kinds: a dapp has no reason to send them.
    case 'result':
    case 'error':
    case 'accounts':
    case 'chain':
      break
  }
  return events
}

/** What to tell the dapp when signing failed. */
function signingError(error: unknown, sending: boolean): WireError {
  if (error instanceof TrystError && error.code !== 'OUTCOME_UNKNOWN') return { code: 'WALLET_ERROR', message: error.message }
  if (sending) return { code: 'OUTCOME_UNKNOWN', message: "The wallet failed while sending, so the transaction may be out. Check the account before asking again" }
  return { code: 'WALLET_ERROR', message: 'The wallet failed after the request was approved. The wallet has the reason' }
}

/** The code to give the dapp for a request that fails the checks. */
const wireCode = (error: TrystError): WireError['code'] => WIRE_ERROR_CODES.find((code) => code === error.code) ?? 'WALLET_ERROR'
