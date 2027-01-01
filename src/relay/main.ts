#!/usr/bin/env bun
import { parseArgs } from 'node:util'
import { startRelay } from './index'

// `bun run relay`: a relay for this computer only. The prototype has no option
// to listen anywhere else.

const { values } = parseArgs({ options: { port: { type: 'string', default: '8787' }, db: { type: 'string' } } })
const port = Number(values.port)
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error(`--port ${values.port} isn't a port`)
  process.exit(1)
}

const relay = startRelay({ port, ...(values.db === undefined ? {} : { path: values.db }) })
console.log(`Tryst relay (prototype, not audited) at ${relay.url}`)
console.log(values.db === undefined ? 'Messages are in memory: stopping it loses them.' : `Messages are in ${values.db}.`)

for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => void relay.stop().then(() => process.exit(0)))
