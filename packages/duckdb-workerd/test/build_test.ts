import assert from 'node:assert/strict'
import {
  assertNoForbiddenTokens,
  FORBIDDEN_TOKENS,
  patchLoader,
  patchNativeLoader,
  PRE_BUNDLE_FORBIDDEN_TOKENS,
  replaceChecked,
  verifyBytes,
} from '../native/dist.ts'

const sampleLoader = [
  'var G={_files:new Map,v:1};',
  've(G,v,u,d,p,b,L,w)}};var kr=1;',
  'new WebAssembly.Module(t);new WebAssembly.Module(binary);',
  'eval("1");eval("2");eval("3");eval("4");eval("5");eval("6");',
  'new Function("a");new Function("b");',
  'const u=self.location.href;',
  'ENVIRONMENT_IS_NODE=((p=(d=globalThis.process)==null?void 0:d.versions)==null?void 0:p.node)&&((b=globalThis.process)==null?void 0:b.type)!="renderer";',
  'function boot(){return(0,kr.default)(opts)}',
].join('\n')

Deno.test('loader patch guards reject missing and duplicate upstream structures', () => {
  assert.equal(replaceChecked('aa bb aa', 'aa', 'cc', 2), 'cc bb cc')
  assert.throws(() => replaceChecked('aa', 'aa', 'cc', 2), /expected 2 occurrences, got 1/)
  assert.throws(() => replaceChecked('aa aa aa', /aa/g, 'cc', 2), /expected 2 occurrences, got 3/)
})

Deno.test('patchLoader rewrites browser globals cleanly and fails on missing tokens', () => {
  const patched = patchLoader(sampleLoader)
  assert.match(patched, /export\{createWorkerdRuntime\}/)
  assert.match(patched, /return nativeModule\(opts\)/)
  assertNoForbiddenTokens(patched, 'sample patched loader', PRE_BUNDLE_FORBIDDEN_TOKENS)
  assert.throws(() => patchLoader(sampleLoader.replace('self.location.href', 'location.href')), /expected 1 occurrences, got 0/)
})

Deno.test('patchNativeLoader enforces exact import.meta.url count and rejects forbidden tokens', () => {
  const patched = patchNativeLoader('const a = import.meta.url; const b = import.meta.url;')
  assert.equal(patched, 'const a = "https://duckdb.invalid/runtime.js"; const b = "https://duckdb.invalid/runtime.js";')
  assertNoForbiddenTokens(patched, 'sample native glue', FORBIDDEN_TOKENS)
  assert.throws(() => patchNativeLoader('const a = import.meta.url;'), /expected 2 occurrences, got 1/)
  assert.throws(() => assertNoForbiddenTokens('if (ENVIRONMENT_IS_NODE) {}', 'test'), /forbidden token: ENVIRONMENT_IS_NODE/)
})

Deno.test('upstream assets must match their pinned bytes', async () => {
  const bytes = new TextEncoder().encode('abc')
  assert.equal(await verifyBytes(bytes, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'), bytes)
  await assert.rejects(() => verifyBytes(bytes, '0'.repeat(64)), /checksum mismatch/)
})
