// A Worker in Miniflare on a free port and its own state directory, for tests.
// Wrangler (mise.toml's) bundles it and reads its config. `wrangler dev` would
// put a proxy in front, which reuses its own connections to workerd and answers
// 500 "Network connection lost" when one closes. restart() kills Miniflare and its workerd and
// starts them again on the same state: a fresh isolate and object, and an
// eviction without a clean shutdown.
import { wranglerTools } from './wrangler-tools.ts'

const here = new URL('.', import.meta.url).pathname
const delay = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function output(cmd: string, args: string[], env?: Record<string, string>): Promise<string> {
  const r = await new Deno.Command(cmd, { args, cwd: here, env, stderr: 'inherit' }).output()
  if (!r.success) throw new Error(`${cmd} ${args.join(' ')} exited ${r.code}`)
  return new TextDecoder().decode(r.stdout).trim()
}

// After an answer that took workerd over five seconds to compute, it closes the
// connection as idle, under whatever request a test sends on it next. So no
// request here reuses one.
const unpooled = { client: Deno.createHttpClient({ poolMaxIdlePerHost: 0 }) }
const pooled = globalThis.fetch
globalThis.fetch = (input, init) => pooled(input, { ...unpooled, ...init })

const { node, wrangler, env } = await wranglerTools()
// A Worker here bundles mecha's edge sources, whose clock reads cron through
// the ticker's node_modules (services/ticker/deno.json) and whose auth routes
// reach WebAuthn through auth's: wrangler's bundler resolves no npm: specifier,
// and the release's edge.ts installs them the same way.
await output(Deno.execPath(), ['install', '--frozen', '--config', `${here}../../services/ticker/deno.json`])
await output(Deno.execPath(), ['install', '--frozen', '--config', `${here}../../services/auth/deno.json`])
await output(Deno.execPath(), ['install', '--frozen', '--config', `${here}../../services/airlock/deno.json`])
await output(Deno.execPath(), ['install', '--frozen', '--config', `${here}../mecha-edge/deno.json`], { DENO_NO_PACKAGE_JSON: '1' })

async function descendants(pid: number): Promise<number[]> {
  const r = await new Deno.Command('pgrep', { args: ['-P', String(pid)] }).output()
  const children = new TextDecoder().decode(r.stdout).split('\n').filter(Boolean).map(Number)
  return [...children, ...(await Promise.all(children.map(descendants))).flat()]
}

export interface Worker {
  origin: string
  restart(): Promise<void>
  stop(): Promise<void>
}

/** Starts the Worker `config` describes, and its companions, keeping state in `state` and its
 * output in `<state>.log{,.err}`. */
export async function startWorker(config: URL, state: string, companions: URL[] = []): Promise<Worker> {
  const bundled = async () => {
    const workers: { config: string; bundle: string }[] = []
    for (const [i, { pathname }] of [config, ...companions].entries()) {
      const bundle = `${state}.bundle-${i}`
      const built = await new Deno.Command(wrangler, { args: ['deploy', '--dry-run', '--config', pathname, '--outdir', bundle], env, cwd: new URL('.', config).pathname, stdout: 'piped', stderr: 'piped' }).output()
      if (!built.success) throw new Error(`wrangler could not bundle ${pathname}:\n${new TextDecoder().decode(built.stdout)}${new TextDecoder().decode(built.stderr)}`)
      workers.push({ config: pathname, bundle })
    }
    return workers
  }
  const log = `${state}.log`
  let child: Deno.ChildProcess
  const terminate = async () => {
    const tree = [child.pid, ...(await descendants(child.pid))]
    for (const pid of tree.reverse()) {
      try { Deno.kill(pid, 'SIGKILL') } catch (e) { if (!(e instanceof Deno.errors.NotFound)) throw e }
    }
    await child.status
    return tree
  }
  const start = async () => {
    // On every start: a test edits the Worker or its config, then restarts it.
    const workers = await bundled()
    const out = await Deno.open(log, { write: true, create: true, truncate: true })
    const err = await Deno.open(`${log}.err`, { write: true, create: true, truncate: true })
    child = new Deno.Command(node, {
      args: [`${here}miniflare.mjs`, JSON.stringify({ wrangler, state, workers })],
      env,
      cwd: here,
      stdout: 'piped',
      stderr: 'piped',
    }).spawn()
    const stderrLog = child.stderr.pipeTo(err.writable)
    const [watch, keep] = child.stdout.tee()
    const stdoutLog = keep.pipeTo(out.writable)
    const logs = async () => {
      await child.status
      await Promise.race([Promise.all([stdoutLog, stderrLog]), delay(1_000)])
      const [stdout, stderr] = await Promise.all([Deno.readTextFile(log), Deno.readTextFile(`${log}.err`)])
      const tail = (text: string) => text.length > 16_000 ? text.slice(-16_000) : text
      return `\nstdout (${log}):\n${tail(stdout)}\nstderr (${log}.err):\n${tail(stderr)}`
    }
    let seen = ''
    const timeout = AbortSignal.timeout(30_000)
    try {
      for await (const chunk of watch.pipeThrough(new TextDecoderStream(), { signal: timeout })) {
        seen += chunk
        const ready = /Ready on (http:\/\/127\.0\.0\.1:[1-9]\d*)[^\r\n]*\r?\n/.exec(seen)
        if (ready) return ready[1]
      }
    } catch (e) {
      await terminate()
      throw new Error(`Miniflare failed to become ready: ${e}\n${seen}${await logs()}`)
    }
    await terminate()
    throw new Error(`Miniflare exited before ready${await logs()}`)
  }
  const stop = async () => {
    const tree = await terminate()
    for (let i = 0; i < 50; i++) {
      const alive = (await Promise.all(tree.map(async (pid) => (await new Deno.Command('kill', { args: ['-0', String(pid)], stderr: 'null' }).output()).success))).some(Boolean)
      if (!alive) break
      await delay(100)
    }
  }
  let origin = await start()
  return {
    get origin() { return origin },
    restart: async () => { await stop(); origin = await start() },
    stop,
  }
}
