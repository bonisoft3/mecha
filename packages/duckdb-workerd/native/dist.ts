import * as path from 'node:path'

const upstreamLoaderSha256 = '63314c80709a6019ba9f78f9eff44b54c121108918b5ef9b836fa80d37fe3c28'
const directory = new URL('../', import.meta.url).pathname

export const FORBIDDEN_TOKENS = [
  'eval(',
  'new Function(',
  'new WebAssembly.Module',
  'require(',
  'ENVIRONMENT_IS_NODE',
  'globalThis.process',
  'process.versions',
] as const

export const PRE_BUNDLE_FORBIDDEN_TOKENS = [
  'eval(',
  'new Function(',
  'new WebAssembly.Module',
  'require(',
  'globalThis.process',
] as const

export function assertNoForbiddenTokens(
  source: string,
  label: string,
  tokens: readonly string[] = FORBIDDEN_TOKENS,
): void {
  for (const forbidden of tokens) {
    if (source.includes(forbidden)) throw new Error(`${label} contains forbidden token: ${forbidden}`)
  }
}

export async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((n) => n.toString(16).padStart(2, '0')).join('')
}

export function replaceChecked(source: string, from: string | RegExp, to: string, count: number): string {
  const found = typeof from === 'string' ? source.split(from).length - 1 : [...source.matchAll(from)].length
  if (found !== count) throw new Error(`DuckDB patch expected ${count} occurrences, got ${found}: ${from}`)
  return source.replaceAll(from, to)
}

export async function verifyBytes(bytes: Uint8Array<ArrayBuffer>, expected: string): Promise<Uint8Array<ArrayBuffer>> {
  const actual = await sha256(bytes)
  if (actual !== expected) throw new Error(`DuckDB checksum mismatch: expected ${expected}, got ${actual}`)
  return bytes
}

export function patchLoader(source: string): string {
  // The browser runtime's methods close over G; copying its maps leaves those closures shared.
  let patched = replaceChecked(source, 'G={_files:new Map,', 'createWorkerdRuntime=()=>{const G={_files:new Map,', 1)
  patched = replaceChecked(patched, 've(G,v,u,d,p,b,L,w)}};var kr=', 've(G,v,u,d,p,b,L,w)}};return G},G=createWorkerdRuntime();export{createWorkerdRuntime};var kr=', 1)
  patched = replaceChecked(patched, 'new WebAssembly.Module(t)', 'unsupportedDynamicWasm()', 1)
  patched = replaceChecked(patched, 'new WebAssembly.Module(binary)', 'unsupportedDynamicWasm()', 1)
  patched = replaceChecked(patched, 'eval(', 'unsupportedDynamicJavaScript(', 6)
  patched = replaceChecked(patched, 'new Function(', 'unsupportedDynamicJavaScript(', 2)
  patched = replaceChecked(patched, 'self.location.href', '"https://duckdb.invalid/runtime.js"', 1)
  patched = replaceChecked(patched, 'ENVIRONMENT_IS_NODE=((p=(d=globalThis.process)==null?void 0:d.versions)==null?void 0:p.node)&&((b=globalThis.process)==null?void 0:b.type)!="renderer"', 'ENVIRONMENT_IS_NODE=false', 1)
  patched = replaceChecked(patched, 'return(0,kr.default)(', 'return nativeModule(', 1)
  return `var process=undefined;
import nativeModule from './native-glue.js';
export {unsupportedDynamicJavaScript};
function unsupportedDynamicJavaScript(){throw Error('Dynamic JavaScript is unsupported by DuckDB workerd');}
function unsupportedDynamicWasm(){throw Error('Dynamic WebAssembly compilation is unsupported by DuckDB workerd');}
` + patched
}

export function patchNativeLoader(source: string): string {
  return replaceChecked(source, 'import.meta.url', '"https://duckdb.invalid/runtime.js"', 2)
}

async function bundle(entry: string, output: string): Promise<void> {
  const result = await new Deno.Command(Deno.execPath(), {
    args: ['bundle', '--config', path.join(directory, 'deno.json'), '--frozen', '--platform', 'browser', '--format', 'esm', '--minify', '--external', '*.wasm', '--output', output, entry],
    cwd: directory,
    stderr: 'inherit',
    stdout: 'inherit',
  }).output()
  if (!result.success) throw new Error('DuckDB bundle command failed')
}

async function main() {
  const [upstreamLoaderPath, releaseDir, outDir, engineVersion, wasmVersion, sdkVersion] = Deno.args
  if (!upstreamLoaderPath || !releaseDir || !outDir || !engineVersion || !wasmVersion || !sdkVersion) {
    throw new Error('Usage: deno run --frozen -A native/dist.ts UPSTREAM_LOADER RELEASE_DIR OUT_DIR ENGINE_VERSION WASM_VERSION SDK_VERSION')
  }
  const [loaderBytes, wasmBytes, wasmHashRaw, glueBytes] = await Promise.all([
    Deno.readFile(upstreamLoaderPath).then((bytes) => verifyBytes(bytes, upstreamLoaderSha256)),
    Deno.readFile(path.join(releaseDir, 'duckdb.wasm')),
    Deno.readTextFile(path.join(releaseDir, 'duckdb.wasm.sha256')),
    Deno.readFile(path.join(releaseDir, 'native-glue.js')),
  ])
  const expectedWasmHash = wasmHashRaw.trim()
  if (!/^[0-9a-f]{64}$/.test(expectedWasmHash)) throw new Error(`Invalid duckdb.wasm.sha256: ${expectedWasmHash}`)
  await verifyBytes(wasmBytes, expectedWasmHash)
  if (!WebAssembly.validate(wasmBytes)) throw new Error('duckdb.wasm is not a valid WebAssembly module')
  const glueHash = await sha256(glueBytes)
  const glueText = new TextDecoder('utf-8', { fatal: true }).decode(glueBytes)
  const loaderText = new TextDecoder('utf-8', { fatal: true }).decode(loaderBytes)

  await Deno.mkdir(outDir, { recursive: true })
  const temporary = await Deno.makeTempDir({ prefix: 'duckdb-workerd-dist-' })
  try {
    const patchedLoader = patchLoader(loaderText)
    const patchedGlue = patchNativeLoader(glueText)
    assertNoForbiddenTokens(patchedLoader, 'patched duckdb.mjs', PRE_BUNDLE_FORBIDDEN_TOKENS)
    assertNoForbiddenTokens(patchedGlue, 'patched native-glue.js', [...FORBIDDEN_TOKENS, 'node:fs', 'node:crypto', 'node:child_process'])
    await Deno.writeTextFile(path.join(temporary, 'duckdb.mjs'), patchedLoader)
    await Deno.writeTextFile(path.join(temporary, 'native-glue.js'), patchedGlue)
    await bundle(path.join(temporary, 'duckdb.mjs'), path.join(temporary, 'bundled.mjs'))
    const rawBundle = await Deno.readTextFile(path.join(temporary, 'bundled.mjs'))
    const bundled = `function unsupportedArrowCodeGeneration(){throw Error('Arrow JavaScript code generation is unsupported by DuckDB workerd');}\n` +
      replaceChecked(rawBundle, 'new Function(', 'unsupportedArrowCodeGeneration(', 1)
    assertNoForbiddenTokens(bundled, 'bundled duckdb.mjs')
    await Deno.writeTextFile(path.join(outDir, 'duckdb.mjs'), bundled)
  } finally {
    await Deno.remove(temporary, { recursive: true })
  }

  await Deno.writeFile(path.join(outDir, 'duckdb.wasm'), wasmBytes)
  await Promise.all(['runtime.js', 'heap-strings.js', 'sqlite-filesystem.js'].map((file) =>
    Deno.copyFile(path.join(directory, 'src', file), path.join(outDir, file))
  ))
  const inputs = await Promise.all([
    'native/env.sh',
    'native/core.sh',
    'native/wasm.sh',
    'native/workerd-wasm.cmake',
    'native/extension_config_workerd.cmake',
    'native/filesystem.patch',
    'native/dist.ts',
  ].map(async (rel) => [rel, await sha256(await Deno.readFile(path.join(directory, rel)))]))
  await Deno.writeTextFile(
    path.join(outDir, 'native-build.json'),
    JSON.stringify({
      engineVersion,
      wasmVersion,
      sdkVersion,
      staticExtensions: ['core_functions', 'json', 'icu', 'nanoarrow', 'httplib'],
      wasmSha256: expectedWasmHash,
      nativeGlueSha256: glueHash,
      inputs: Object.fromEntries(inputs),
    }, null, 2) + '\n',
  )
}

if (import.meta.main) await main()
