import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'

// Builds what gets deployed: a dapp's page, a wallet's page, and the relay as a
// Cloudflare Worker. Each place to deploy to has its own script next to this.

export type Addresses = {
  relay: string
  /** The wallet page, which the dapp's QR code opens. */
  wallet: string
  /** A node for Base Sepolia. */
  rpc: string
}

const here = import.meta.dir

/** What every page is served with. It may only run its own script, and talk to the relay and the node; `local` adds this computer, for development. */
const headers = (local: boolean): Record<string, string> => ({
  'Content-Security-Policy': `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src https:${local ? ' http://127.0.0.1:*' : ''}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  // After the first visit, browsers go straight to https.
  ...(local ? {} : { 'Strict-Transport-Security': 'max-age=2592000' }),
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
})

async function bundle(options: Bun.BuildConfig): Promise<void> {
  const { success, logs } = await Bun.build({ target: 'browser', minify: true, ...options })
  if (!success) throw new Error(logs.map(String).join('\n'))
}

/** One page, as files that any web server can hand out. Cloudflare reads the headers from `_headers`. */
export async function buildPage(page: 'dapp' | 'wallet', out: string, { relay, wallet, rpc }: Addresses): Promise<void> {
  rmSync(out, { recursive: true, force: true })
  await bundle({
    entrypoints: [join(here, 'pages', page, 'index.html')],
    outdir: out,
    publicPath: '/',
    define: { RELAY_URL: JSON.stringify(relay), WALLET_URL: JSON.stringify(wallet), RPC_URL: JSON.stringify(rpc) },
  })
  const local = [relay, wallet, rpc].some((url) => url.startsWith('http://127.0.0.1:'))
  await Bun.write(join(out, '_headers'), ['/*', ...Object.entries(headers(local)).map(([name, value]) => `  ${name}: ${value}`), ''].join('\n'))
}

export async function buildRelay(out: string): Promise<void> {
  rmSync(out, { recursive: true, force: true })
  mkdirSync(out, { recursive: true })
  await bundle({ entrypoints: [join(here, '../src/relay/worker.ts')], outdir: out, naming: 'worker.js' })
}

/** Serves a built page on this computer, with the headers it gets when it's deployed. */
export function servePage(dir: string, port = 0): Bun.Server<undefined> {
  return Bun.serve({
    port,
    hostname: '127.0.0.1',
    async fetch(request) {
      const { pathname } = new URL(request.url)
      const file = Bun.file(join(dir, pathname === '/' ? 'index.html' : pathname.replaceAll('..', '')))
      if (pathname === '/_headers' || !(await file.exists())) return new Response('Not found\n', { status: 404 })
      return new Response(file, { headers: headers(true) })
    },
  })
}
