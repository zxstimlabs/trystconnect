// build.ts writes these into the page.
declare const RELAY_URL: string
declare const WALLET_URL: string
declare const RPC_URL: string

export const RELAY = RELAY_URL
export const WALLET = WALLET_URL
export const RPC = RPC_URL

/** Base Sepolia, a test network: what it holds is worth nothing. */
export const CHAIN = 84532
export const CHAIN_NAME = 'Base Sepolia'

export const transactionPage = (hash: string) => `https://sepolia.basescan.org/tx/${hash}`
export const FAUCETS = 'https://docs.base.org/get-started/get-funds'
