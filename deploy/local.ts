/**
 * Deploys to this computer: both pages and a relay, with Anvil standing in for
 * Base Sepolia. Start that first:
 *
 *   anvil --chain-id 84532
 *   bun run deploy:local
 */
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { startRelay } from '../src/relay'
import { buildPage, servePage } from './build'

const { values } = parseArgs({ options: { rpc: { type: 'string', default: 'http://127.0.0.1:8545' }, port: { type: 'string', default: '8788' } } })
const port = Number(values.port)
const out = join(import.meta.dir, '../dist/local')
const relay = startRelay({ port: port + 2 })
const addresses = { relay: relay.url, wallet: `http://127.0.0.1:${port + 1}`, rpc: values.rpc }
await Promise.all([buildPage('dapp', join(out, 'dapp'), addresses), buildPage('wallet', join(out, 'wallet'), addresses)])
const dapp = servePage(join(out, 'dapp'), port)
servePage(join(out, 'wallet'), port + 1)
console.log(`The dapp:   ${dapp.url.origin}\nThe wallet: ${addresses.wallet}\nThe relay:  ${relay.url}`)
