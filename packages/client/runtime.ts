import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** A build-local engine link preserves one patched DB across npm consumers. */
export async function clientEngineConfig(work: string, map: { imports: Record<string, string>; scopes?: Record<string, Record<string, string>> }): Promise<string> {
  const source = new URL('./runtime/', import.meta.url)
  const runtime = join(work, 'client-engine')
  await Deno.mkdir(runtime, { recursive: true })
  for (const file of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'tanstack-db.patch', 'electric-collection.patch', 'electric-client.patch']) {
    await Deno.copyFile(new URL(file, source), join(runtime, file))
  }
  const installed = await new Deno.Command(Deno.execPath(), {
    args: [
      'run', '-A', '--no-config', '--node-modules-dir=none', '--lock', fileURLToPath(new URL('installer.lock', source)), '--frozen',
      'npm:pnpm@10.32.1', 'install', '--frozen-lockfile', '--ignore-scripts',
    ],
    cwd: runtime,
    env: { DENO_NO_PACKAGE_JSON: '1' },
    stdout: 'piped', stderr: 'piped',
  }).output()
  if (!installed.success) throw new Error(`client engine installation failed: ${new TextDecoder().decode(installed.stdout)}\n${new TextDecoder().decode(installed.stderr)}`)
  const file = join(work, 'client-engine.json')
  await Deno.writeTextFile(file, JSON.stringify({
    ...map,
    nodeModulesDir: 'auto',
    links: ['@tanstack/db', '@tanstack/electric-db-collection', '@electric-sql/client'].map(name => join(runtime, 'node_modules', name)),
  }))
  return file
}
