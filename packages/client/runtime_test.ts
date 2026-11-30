import assert from 'node:assert/strict'
import { clientEngineConfig } from './runtime.ts'

Deno.test('a relocated frozen engine retains joined loading and installed snapshot receipts', async () => {
  const work = await Deno.makeTempDir({ prefix: 'mecha-engine-contract-' })
  try {
    const config = await clientEngineConfig(work, { imports: { '@tanstack/db': 'npm:@tanstack/db@1.0.0-rc.1.4', '@tanstack/electric-db-collection': 'npm:@tanstack/electric-db-collection@1.0.0-rc.1.4' } })
    await Deno.copyFile(new URL('./src/fake-electric.ts', import.meta.url), `${work}/fake-electric.ts`)
    const source = `${work}/entry.ts`
    await Deno.writeTextFile(source, `
import { createCollection, createLiveQueryCollection, BasicIndex, eq, IR, getLoadSubsetDemandKey } from '@tanstack/db';
import { electricCollectionOptions } from '@tanstack/electric-db-collection';
import { fakeElectric } from './fake-electric.ts';
let root;
const gate=Promise.withResolvers();
const a=createCollection({id:'a',getKey:r=>r.id,sync:{sync(s){root=s;s.markReady()}}});
const b=createCollection({id:'b',getKey:r=>r.id,syncMode:'on-demand',sync:{sync(s){s.markReady();return {loadSubset(){return gate.promise}}}}});
b.createIndex(r=>r.id,{indexType:BasicIndex});
const view=createLiveQueryCollection({query:q=>q.from({a}).join({b},({a,b})=>eq(a.link,b.id),'left').select(({a,b})=>({id:a.id,name:b.name}))});
const sub=view.subscribeChanges(()=>{}, {includeInitialState:false});
try {
 await view.preload();root.begin();root.write({type:'insert',value:{id:'r',link:'b'}});root.commit();
 await new Promise(r=>setTimeout(r,10));
 if(!view.isLoadingSubset)throw new Error('unpatched engine reached the build');
 gate.resolve();
}finally{sub.unsubscribe();await view.cleanup();await Promise.all([a.cleanup(),b.cleanup()]);}
const fake=fakeElectric({schema:{item:{id:{type:'text'}}},rows:{item:[{id:'a'}]}});
let metadata;
const options=electricCollectionOptions({getKey:r=>r.id,syncMode:'on-demand',shapeOptions:{url:'http://localhost:0/v1/shape',params:{table:'item'},fetchClient:fake.fetcher,onError:error=>{throw error}}});
const sync=options.sync.sync;
options.sync.sync=params=>{metadata=params.metadata;return sync(params)};
const items=createCollection(options);
items.startSyncImmediate();
try {
 const demand={where:new IR.Func('eq',[new IR.PropRef(['id']),new IR.Value('a')])};
 await items._sync.loadSubset(demand);
 const receipts=metadata.collection.getApplied('electric:subset-receipts');
 if(items.get('a')?.id!=='a'||receipts?.length!==1||receipts[0].rowCount!==1||receipts[0].demand!==getLoadSubsetDemandKey(demand))throw new Error('relocated transport did not install its snapshot receipt');
}finally{await items.cleanup();}
`)
    const built = await new Deno.Command(Deno.execPath(), {
      args: ['bundle', '--config', config, '--platform', 'deno', '--output', `${work}/built.js`, source],
      env: { DENO_NO_PACKAGE_JSON: '' },
      stdout: 'piped', stderr: 'piped',
    }).output()
    assert.equal(built.code, 0, new TextDecoder().decode(built.stderr))
    const result = await new Deno.Command(Deno.execPath(), {
      args: ['run', '-A', '--no-config', `${work}/built.js`], stdout: 'piped', stderr: 'piped',
    }).output()
    assert.equal(result.code, 0, new TextDecoder().decode(result.stderr))
  } finally { await Deno.remove(work, { recursive: true }) }
})
