// Runs bundled Workers in one Miniflare, for local-worker.ts. Its argument is
// JSON: wrangler's executable, the state directory, and each Worker's config
// and bundle directory.
import { readdirSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

const { wrangler, state, workers } = JSON.parse(process.argv[2])
// The executable is a shell shim under some of mise's npm layouts, and a link
// into the package under others.
const beside = path.join(path.dirname(wrangler), '../wrangler/package.json')
const root = realpathSync(wrangler).includes('/wrangler/bin/') ? path.join(path.dirname(realpathSync(wrangler)), '../package.json') : realpathSync(beside)
const require = createRequire(root)
const { unstable_getMiniflareWorkerOptions, unstable_readConfig } = require(path.dirname(root))
const { convertV4MiniflareOptions, Log, LogLevel, Miniflare } = require('miniflare')

const moduleType = (file) => {
  if (/\.m?js$/.test(file)) return 'ESModule'
  if (file.endsWith('.wasm')) return 'CompiledWasm'
  if (/\.(data|tgz|bin)$/.test(file)) return 'Data'
  if (/\.(txt|html|sql)$/.test(file)) return 'Text'
}

const mf = new Miniflare(convertV4MiniflareOptions({
  host: '127.0.0.1',
  port: 0,
  log: new Log(LogLevel.INFO),
  resourcePersistencePath: state,
  unsafeTriggerHandlers: true,
  workers: workers.map(({ config, bundle }) => {
    const { workerOptions: { modulesRules: _, ...options }, main } = unstable_getMiniflareWorkerOptions(config)
    const entry = `${path.basename(main).replace(/\.[^.]+$/, '')}.js`
    const modules = readdirSync(bundle, { recursive: true }).filter(moduleType).sort((a, b) => (b === entry) - (a === entry))
    if (modules[0] !== entry) throw new Error(`${bundle} holds no ${entry}`)
    return {
      ...options,
      name: unstable_readConfig({ config }).name,
      modulesRoot: bundle,
      modules: modules.map((file) => ({ type: moduleType(file), path: path.join(bundle, file), contents: readFileSync(path.join(bundle, file)) })),
    }
  }),
}))
console.log(`Ready on ${(await mf.ready).origin}`)
