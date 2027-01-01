import { z } from 'zod'
import { utf8ToBytes } from '../core/bytes'
import { RPC_CODES, TrystError } from '../core/errors'
import type { DappEvent, Pairing, Session, TrystDapp } from './index'

// An EIP-1193 provider over TrystDapp: what viem, ethers and wagmi expect of a wallet.

/** EIP-1193's error: a number to branch on. `cause` is the TrystError, with its code and, when the outcome isn't certain, its requestId. */
export class ProviderRpcError extends Error {
  override name = 'ProviderRpcError'
  readonly code: number
  constructor(cause: TrystError) {
    // Libraries look for these words as well as the number.
    super(cause.code === 'USER_REJECTED' ? `User rejected the request. ${cause.message}` : cause.message, { cause })
    this.code = RPC_CODES[cause.code]
  }
}

export type ProviderEvents = {
  /** The code to show, once a connection begins. */
  display_uri: [uri: string]
  connect: [info: { chainId: string }]
  disconnect: [error: ProviderRpcError]
  accountsChanged: [accounts: string[]]
  chainChanged: [chainId: string]
}
type Listener<K extends keyof ProviderEvents> = (...args: ProviderEvents[K]) => void
type Listeners = { [K in keyof ProviderEvents]: Set<Listener<K>> }

export type ProviderOptions = {
  dapp: TrystDapp
  /**
   * Asks the person for the digits their wallet shows, and shows them the
   * connected accounts in full. Called again after a wrong answer. Null when
   * they have none: then someone else's wallet was connected, and it's let go.
   */
  askDigits: (accounts: readonly string[]) => Promise<string | null>
  /** The chains to ask for. The first is current at the start. */
  chains: readonly [number, ...number[]]
  /** Your own RPC for each chain, for calls that only read. They never go to the wallet or the relay. */
  rpc?: Readonly<Record<number, string>>
}

/** How often the wallet gets its digits again while the person is asked for them, in case the relay lost them. */
const REMIND = 3000

const hex = (n: number) => `0x${n.toString(16)}`
const Params = z.array(z.unknown())
const ChainParams = z.tuple([z.looseObject({ chainId: z.string() })])
const RpcAnswer = z.object({ result: z.unknown().optional(), error: z.object({ code: z.number(), message: z.string() }).optional() })
const Fields = z.record(z.string(), z.unknown())

const textToHex = (text: string) => `0x${Array.from(utf8ToBytes(text), (b) => b.toString(16).padStart(2, '0')).join('')}`

/** Parameters as wallets take them: libraries spell the same request in several ways. */
function normalize(method: string, params: readonly unknown[]): unknown[] {
  const [first, second, ...rest] = params
  if (method === 'personal_sign' && typeof first === 'string' && !/^0x(?:[0-9a-f]{2})*$/i.test(first)) return [textToHex(first), second]
  if (method === 'personal_sign') return [first, second]
  if (method === 'eth_signTypedData_v4' && typeof second === 'object') return [first, JSON.stringify(second)]
  const fields = method === 'eth_sendTransaction' ? Fields.safeParse(first).data : undefined
  if (fields) {
    // `type` only says how fees are given, and the wallet decides those. `input` is `data`'s other name.
    const { type: _type, input, ...transaction } = fields
    if (input !== undefined && transaction.data !== undefined && input !== transaction.data) throw new TrystError('INVALID_PARAMS', "The transaction's data and input differ")
    if (input !== undefined) transaction.data = input
    return [Object.fromEntries(Object.entries(transaction).filter(([, value]) => value !== undefined && value !== null))]
  }
  return [first, second, ...rest].slice(0, params.length)
}

export class TrystProvider {
  readonly #dapp: TrystDapp
  readonly #askDigits: ProviderOptions['askDigits']
  readonly #chains: readonly [number, ...number[]]
  readonly #rpc: Readonly<Record<number, string>>
  readonly #listeners: Listeners = { display_uri: new Set(), connect: new Set(), disconnect: new Set(), accountsChanged: new Set(), chainChanged: new Set() }
  #session: Session | null = null
  #chain: number
  #connecting: Promise<string[]> | null = null
  #rpcId = 0

  constructor({ dapp, askDigits, chains, rpc = {} }: ProviderOptions) {
    this.#dapp = dapp
    this.#askDigits = askDigits
    this.#chains = chains
    this.#rpc = rpc
    this.#chain = chains[0]
    dapp.subscribe((event) => this.#took(event))
  }

  get accounts(): readonly string[] {
    return this.#session?.accounts ?? []
  }
  get chainId(): number {
    return this.#chain
  }
  get session(): Session | null {
    return this.#session
  }

  /** Picks up a saved session, if there is one: the newest. Call it before reading `accounts`. */
  async restore(): Promise<boolean> {
    const saved = (await this.#dapp.sessions()).filter((s) => s.confirmed).toSorted((a, b) => b.createdAt - a.createdAt)[0]
    if (saved) this.#use(saved)
    return saved !== undefined
  }

  /** Pairs with a wallet: emits `display_uri`, and resolves with the accounts once it's approved. */
  async connect({ signal }: { signal?: AbortSignal } = {}): Promise<string[]> {
    return this.#coded(async () => {
      const pairing: Pairing = await this.#dapp.pair({ chains: this.#chains }, signal ? { signal } : {})
      this.#emit('display_uri', pairing.uri)
      const session = await this.#confirm(await this.#dapp.waitForWallet(pairing.id, { signal }))
      this.#use(session)
      this.#emit('connect', { chainId: hex(this.#chain) })
      this.#emit('accountsChanged', [...session.accounts])
      return [...session.accounts]
    })
  }

  /** Has the person check that it's their own wallet, before anything uses its accounts. */
  async #confirm(session: Session): Promise<Session> {
    const remind = setInterval(() => void this.#dapp.refresh(session.id).catch(() => {}), REMIND)
    try {
      return await this.#typed(session)
    } finally {
      clearInterval(remind)
    }
  }

  async #typed(session: Session): Promise<Session> {
    for (;;) {
      const digits = await this.#askDigits(session.accounts).catch(async (error: unknown) => {
        // The window failed: don't leave a connection that nobody confirmed.
        await this.#dapp.disconnect(session.id)
        throw error
      })
      if (digits === null) {
        await this.#dapp.disconnect(session.id)
        throw new TrystError('USER_REJECTED', "The connected wallet wasn't confirmed")
      }
      try {
        return await this.#dapp.confirm(session.id, digits)
      } catch (error) {
        if (!(error instanceof TrystError) || error.code !== 'WRONG_CODE' || !error.retryable) throw error
      }
    }
  }

  async disconnect(): Promise<void> {
    const session = this.#session
    if (!session) return
    this.#session = null
    await this.#coded(() => this.#dapp.disconnect(session.id))
    this.#left()
  }

  async request({ method, params = [] }: { method: string; params?: unknown }): Promise<unknown> {
    return this.#coded(() => this.#request(method, Params.catch([params]).parse(params)))
  }

  async #request(method: string, params: unknown[]): Promise<unknown> {
    switch (method) {
      case 'eth_accounts':
        return [...this.accounts]
      case 'eth_chainId':
        return hex(this.#chain)
      case 'net_version':
        return String(this.#chain)
      case 'eth_requestAccounts':
        if (this.#session) return [...this.#session.accounts]
        // Two calls at once show one code.
        this.#connecting ??= this.connect().finally(() => (this.#connecting = null))
        return this.#connecting
      case 'personal_sign':
      case 'eth_signTypedData_v4':
      case 'eth_sendTransaction':
        return this.#dapp.request(this.#connected().id, { chain: this.#chain, method, params: normalize(method, params) })
      case 'wallet_switchEthereumChain':
      case 'wallet_addEthereumChain':
        return this.#switch(method, params)
      default:
        if (/^(?:wallet|personal|eth_sign|eth_sendRaw)/.test(method)) throw new TrystError('UNSUPPORTED_METHOD', `Tryst doesn't support ${method}`)
        return this.#read(method, params)
    }
  }

  /** Every request names its chain, so a chain the session has needs no word from the wallet. For another of Tryst's six, the person is asked. */
  async #switch(method: string, params: unknown[]): Promise<null> {
    const session = this.#connected()
    const wanted = ChainParams.safeParse(params).data
    if (!wanted) throw new TrystError('INVALID_PARAMS', `${method} needs a chainId`)
    const [{ chainId }] = wanted
    const chain = Number(chainId)
    if (!session.chains.includes(chain)) {
      await this.#dapp.request(session.id, { chain: this.#chain, method, params: [{ chainId }] })
      const updated = (await this.#dapp.sessions()).find((s) => s.id === session.id)
      if (updated) this.#session = updated
    }
    this.#changeChain(chain)
    return null
  }

  async #read(method: string, params: unknown[]): Promise<unknown> {
    const url = this.#rpc[this.#chain]
    if (!url) throw new TrystError('UNSUPPORTED_METHOD', `${method} only reads the chain: give the provider your own RPC for chain ${this.#chain}`)
    const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++this.#rpcId, method, params }) })
    const answer = RpcAnswer.parse(await response.json())
    if (answer.error) throw Object.assign(new Error(answer.error.message), { code: answer.error.code })
    return answer.result
  }

  #connected(): Session {
    if (!this.#session) throw new TrystError('NOT_CONNECTED', 'No wallet is connected')
    return this.#session
  }

  #use(session: Session): void {
    this.#session = session
    if (!session.chains.includes(this.#chain)) this.#chain = session.chains[0] ?? this.#chain
  }

  #took(event: DappEvent): void {
    if (event.session !== this.#session?.id) return
    switch (event.type) {
      case 'accounts':
        this.#session = { ...this.#session, accounts: event.accounts }
        this.#emit('accountsChanged', [...event.accounts])
        break
      case 'chain':
        if (!this.#session.chains.includes(event.chain)) this.#session = { ...this.#session, chains: [...this.#session.chains, event.chain] }
        this.#changeChain(event.chain)
        break
      case 'disconnected':
        this.#session = null
        this.#left()
        break
    }
  }

  #changeChain(chain: number): void {
    if (chain === this.#chain) return
    this.#chain = chain
    this.#emit('chainChanged', hex(chain))
  }

  #left(): void {
    this.#emit('accountsChanged', [])
    this.#emit('disconnect', new ProviderRpcError(new TrystError('NOT_CONNECTED', 'The wallet disconnected')))
  }

  async #coded<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run()
    } catch (error) {
      throw error instanceof TrystError ? new ProviderRpcError(error) : error
    }
  }

  on<K extends keyof ProviderEvents>(event: K, listener: Listener<K>): this {
    this.#listeners[event].add(listener)
    return this
  }
  once<K extends keyof ProviderEvents>(event: K, listener: Listener<K>): this {
    const run: Listener<K> = (...args) => {
      this.removeListener(event, run)
      listener(...args)
    }
    return this.on(event, run)
  }
  removeListener<K extends keyof ProviderEvents>(event: K, listener: Listener<K>): this {
    this.#listeners[event].delete(listener)
    return this
  }
  #emit<K extends keyof ProviderEvents>(event: K, ...args: ProviderEvents[K]): void {
    for (const listener of this.#listeners[event]) listener(...args)
  }
}
