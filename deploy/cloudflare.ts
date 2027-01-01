/**
 * Deploys to Cloudflare: three Workers on workers.dev. It uses the `cf`
 * command's login (`cf auth login`), and only ever touches these three names.
 *
 *   bun run deploy:cloudflare --subdomain <yours> [--domain relay=<name>] [--dry-run] [relay] [wallet] [dapp]
 *
 * `--domain` gives the relay, or another part, a name of your own, on a domain
 * the account has. Cloudflare then adds the DNS record and the certificate.
 *
 * `cf` can't read its config file under Bun, so this writes what `cf build`
 * would have made of one, and deploys that.
 */
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { buildPage, buildRelay } from './build'

const NAMES = { relay: 'tryst-relay', wallet: 'tryst-wallet', dapp: 'tryst-dapp' } as const
type Part = keyof typeof NAMES
const isPart = (name: string): name is Part => name in NAMES

const { values, positionals } = parseArgs({ allowPositionals: true, options: { subdomain: { type: 'string' }, domain: { type: 'string', multiple: true, default: [] }, 'dry-run': { type: 'boolean', default: false } } })
if (!values.subdomain || !/^[a-z0-9-]+$/.test(values.subdomain)) throw new Error('Which workers.dev name? Pass --subdomain')
/** The parts with a name of their own. */
const domains = new Map(
  values.domain.map((text) => {
    const [part = '', name = '', ...rest] = text.split('=')
    if (!isPart(part) || !/^([a-z0-9-]+\.)+[a-z]+$/.test(name) || rest.length) throw new Error(`--domain ${text} isn't like relay=tryst.example.com`)
    return [part, name] as const
  }),
)
const wrong = positionals.find((name) => !isPart(name))
if (wrong !== undefined) throw new Error(`There is no "${wrong}": choose from relay, wallet and dapp`)
const parts = positionals.length ? positionals.filter(isPart) : (['relay', 'wallet', 'dapp'] as const)

const cf = Bun.which('cf')
if (!cf) throw new Error("Cloudflare's cf command isn't installed")
const addressOf = (part: Part) => `https://${domains.get(part) ?? `${NAMES[part]}.${values.subdomain}.workers.dev`}`
const addresses = { relay: addressOf('relay'), wallet: addressOf('wallet'), rpc: 'https://sepolia.base.org' }

for (const part of parts) {
  const root = join(import.meta.dir, '../dist/cloudflare', NAMES[part])
  const output = join(root, '.cloudflare/output/v1')
  const worker = join(output, 'workers/default')
  rmSync(root, { recursive: true, force: true })
  if (part === 'relay') await buildRelay(join(worker, 'bundle'))
  else await buildPage(part, join(worker, 'assets'), addresses)
  const config = {
    name: NAMES[part],
    compatibilityDate: '2026-11-17',
    workersDev: true,
    previewUrls: false,
    ...(domains.has(part) ? { domains: [domains.get(part)] } : {}),
    // No logs, of anyone.
    observability: { enabled: false },
    ...(part === 'relay'
      ? {
          env: { RELAY: { type: 'durable-object', worker: NAMES.relay, exportName: 'Relay' } },
          exports: { Relay: { type: 'durable-object', storage: 'sqlite' } },
          manifest: { type: 'partial', mainModule: 'worker.js', modules: {} },
        }
      : {}),
  }
  await Bun.write(join(output, 'config.json'), JSON.stringify({ buildContext: { isPreview: false } }))
  await Bun.write(join(worker, 'worker.config.json'), JSON.stringify(config, null, 2))
  await Bun.write(join(root, 'package.json'), JSON.stringify({ name: NAMES[part], private: true, type: 'module' }))
  console.log(`── ${NAMES[part]}: ${addressOf(part)}`)
  const run = Bun.spawn([process.execPath, '--bun', cf, 'deploy', '--prebuilt', ...(values['dry-run'] ? ['--dry-run'] : [])], { cwd: root, stdio: ['ignore', 'inherit', 'inherit'] })
  if ((await run.exited) !== 0) process.exit(1)
}
