import 'fake-indexeddb/auto';
import {indexedDB} from 'fake-indexeddb';
import {Effect} from 'effect';
import {createHeliaLight} from 'helia';
import {unixfs} from '@helia/unixfs';
import {fixedSize} from 'ipfs-unixfs-importer/chunker';
import {MemoryBlockstore} from 'blockstore-core';
import {MemoryDatastore} from 'datastore-core';
import {CID} from 'multiformats/cid';
import {decode, encode} from '@ipld/dag-pb';
import {identity} from 'multiformats/hashes/identity';
import {sha256} from 'multiformats/hashes/sha2';
import {randomBytes} from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import {BrowserIpfs, ReceivedBlocks, SnapshotPins} from '../src/transport/ipfs.ts';
import {IpfsReservations} from '../src/storage/ipfs.ts';
import {LocalVault} from '../src/storage/indexeddb.ts';
import {encodeArticle} from '../src/domain/article.ts';
import {validateSnapshotDag, snapshotDagBytes, encodeSnapshotDag, decodeSnapshotDag} from '../src/domain/dag.ts';
import {meshRoutes} from './mesh-fixture.ts';
import type {Listing, SnapshotBlock} from '../src/domain/types.ts';

const fixture = () => encodeArticle({url:'https://example.org/original-dag',title:'Synthetic original DAG',byline:'Fixture',capturedAt:Date.now(),content:`<p>${randomBytes(300000).toString('hex')}</p>`});
async function collect(blocks: MemoryBlockstore, root: CID) {
  const dag: SnapshotBlock[] = [];
  const pending=[root], seen=new Set<string>();
  while(pending.length) {
    const cid=pending.pop(); if(!cid)break; if(cid.multihash.code===0)continue; if(seen.has(cid.toV1().toString()))continue; seen.add(cid.toV1().toString());
    const chunks: Uint8Array[] = []; let size = 0;
    for await (const chunk of blocks.get(cid)) {chunks.push(chunk); size += chunk.length;}
    const bytes = new Uint8Array(size); let offset = 0;
    for (const chunk of chunks) {bytes.set(chunk, offset); offset += chunk.length;}
    dag.push({cid: cid.toString(), bytes});
    if(cid.code===0x70)pending.push(...decode(bytes).Links.map(link=>link.Hash));
  }
  return dag;
}
for (const layout of ['raw','128k','nonraw','canonical','v0-children','identity-child'] as const) await test(`original ${layout} graph survives storage and offline native contribution`, async () => {
  const copy = layout === 'identity-child' ? await encodeArticle({url:'https://example.org/identity-child',title:'Embedded leaf',byline:'Fixture',capturedAt:Date.now(),content:'<p>Native embedded identity child fixture.</p>'}) : await fixture(), sourceBlocks = new MemoryBlockstore();
  const source = createHeliaLight({blockstore:sourceBlocks,datastore:new MemoryDatastore(),routers:[]}); await source.start();
  let root: CID;
  try {
    if (layout === 'raw') {root = CID.createV1(0x55, await sha256.digest(copy.bytes)); await sourceBlocks.put(root, copy.bytes);}
    else root = (await unixfs(source).addBytes(copy.bytes, {cidVersion:layout === 'v0-children' ? 0 : 1, rawLeaves:layout !== 'nonraw' && layout !== 'v0-children', chunker:fixedSize({chunkSize:layout === 'identity-child' ? 64 : layout === 'canonical' ? 262144 : 131072})})).toV1();
    if(layout === 'identity-child') {
      const chunks=[];for await(const bytes of sourceBlocks.get(root))chunks.push(bytes);
      const node=decode(Buffer.concat(chunks)), first=node.Links[0];assert(first);
      const leaf=[];for await(const bytes of sourceBlocks.get(first.Hash))leaf.push(bytes);
      first.Hash=CID.createV1(0x55,identity.digest(Buffer.concat(leaf)));
      const encoded=encode(node);root=CID.createV1(0x70,await sha256.digest(encoded));await sourceBlocks.put(root,encoded);
    }
  } finally {await source.stop();}
  const graph = await collect(sourceBlocks, root);
  const routes = meshRoutes(), {content:_,...article} = copy.article;
  const listing: Listing = {...article,id:'a'.repeat(64),pubkey:'b'.repeat(64),createdAt:Date.now(),cid:root.toString(),routes,urlHash:copy.urlHash,contentHash:copy.contentHash,blobHash:copy.blobHash,size:copy.size};
  const contributed = new MemoryBlockstore();
  let enabled = false, contributors = 0, canonicalImports = 0;
  const adapter = new BrowserIpfs({reservations:new IpfsReservations({name:crypto.randomUUID(),indexedDB}),readBudget:()=>Promise.resolve(),consent:{get:()=>Promise.resolve(enabled),set:value=>{enabled=value;return Promise.resolve();}},createNode:async contributing=>{
    if (contributing) contributors++;
    const received = contributing ? undefined : new ReceivedBlocks({maximumBytes:copy.size+65536});
    const blocks = contributing ? contributed : received ?? sourceBlocks;
    const node = createHeliaLight({blockstore:blocks,datastore:new MemoryDatastore(),routers:[]}); await node.start();
    if(!contributing) node.addBlockBroker({name:'synthetic-original-source',retrieve:async(cid,options)=>{options?.signal?.throwIfAborted();const chunks=[];for await(const chunk of sourceBlocks.get(cid))chunks.push(chunk);return new Uint8Array(Buffer.concat(chunks));},announce:()=>Promise.resolve()});
    const fs = unixfs(node), pins = new SnapshotPins(node.pins);
    return {snapshotBlocks:()=>received?.snapshotBlocks() ?? graph,restore:async(dag,signal)=>{for(const block of dag){signal.throwIfAborted();await blocks.put(CID.parse(block.cid),block.bytes,{signal});}},
      add:async(bytes,signal)=>{canonicalImports++;return (await fs.addBytes(bytes,{signal,cidVersion:1,rawLeaves:true,chunker:fixedSize({chunkSize:262144})})).toString();},
      pin:(cid,signal)=>pins.pin(cid,signal),unpin:cid=>pins.unpin(cid),isPinned:cid=>pins.isPinned(cid),collect:()=>node.gc(),read:(cid,signal)=>fs.cat(CID.parse(cid),{signal}),routes:()=>routes,dial:()=>Promise.resolve(),close:async()=>{await node.stop();}};
  }});
  const vault = new LocalVault({name:crypto.randomUUID(),indexedDB});
  try {
    const read = await Effect.runPromise(adapter.readEffect(listing));
    assert.equal(contributors,0); assert.equal(enabled,false);
    await vault.saveRecord(read,{shared:true});
    for await (const {cid} of sourceBlocks.getAll()) await sourceBlocks.delete(cid);
    const saved = await vault.getRecord(copy.blobHash); assert(saved?.dag); assert.equal(saved.knownCid,listing.cid);
    assert.deepEqual(saved.bytes,copy.bytes);
    const result = await Effect.runPromise(adapter.mirrorEffect(saved));
    assert.equal(result.cid,listing.cid); assert.equal(canonicalImports,0);
    const restored = createHeliaLight({blockstore:contributed,datastore:new MemoryDatastore(),routers:[]}); await restored.start();
    try {const chunks=[];for await(const chunk of unixfs(restored).cat(root))chunks.push(chunk);assert.deepEqual(Buffer.concat(chunks),Buffer.from(copy.bytes));} finally {await restored.stop();}
  } finally {await Effect.runPromise(adapter.resetEffect());}
});

await test('graph rejects corrupt, missing, unrelated, duplicate and wrong-file provenance; cancellation stays local',async()=>{
  const copy=await fixture(),cid=CID.createV1(0x55,await sha256.digest(copy.bytes)).toString(),dag=[{cid,bytes:copy.bytes}];
  assert.deepEqual(decodeSnapshotDag(encodeSnapshotDag(dag)),dag);
  await validateSnapshotDag(cid,dag,copy.bytes);
  await assert.rejects(validateSnapshotDag(cid,[{cid,bytes:copy.bytes.slice(1)}],copy.bytes));
  await assert.rejects(validateSnapshotDag(cid,[],copy.bytes));
  await assert.rejects(validateSnapshotDag(cid,[...dag,...dag],copy.bytes));
  const extra=new Uint8Array([1]),extraCid=CID.createV1(0x55,await sha256.digest(extra)).toString();
  await assert.rejects(validateSnapshotDag(cid,[...dag,{cid:extraCid,bytes:extra}],copy.bytes));
  await assert.rejects(validateSnapshotDag(cid,dag,copy.bytes.slice(1)));
  const abort=new AbortController();abort.abort();await assert.rejects(validateSnapshotDag(cid,dag,copy.bytes,abort.signal));
});

await test('first saved root is stable, same-root enriches, graph bytes consume archive quota',async()=>{
  const copy=await fixture(), cid=CID.createV1(0x55,await sha256.digest(copy.bytes)).toString(),dag=[{cid,bytes:copy.bytes}];
  const vault=new LocalVault({name:crypto.randomUUID(),indexedDB});
  await vault.saveRecord({...copy,knownCid:cid},{pendingShare:true});
  await vault.saveRecord({...copy,knownCid:cid,dag});
  const alias=CID.createV1(0x70,await sha256.digest(new Uint8Array([1]))).toString();
  const saved=await vault.saveRecord({...copy,knownCid:alias});
  assert.equal(saved.knownCid,cid);assert.deepEqual(saved.dag,dag);assert.equal(saved.pendingShare,true);
  const small=new LocalVault({name:crypto.randomUUID(),indexedDB,maxBytes:copy.size+snapshotDagBytes(dag)-1});
  await assert.rejects(small.saveRecord({...copy,knownCid:cid,dag}),/cache size limit/);
});

await test('received blocks remain unavailable to network get, but retain a bounded original graph',async()=>{
  const bytes=new Uint8Array([1,2,3]),cid=CID.createV1(0x55,await sha256.digest(bytes));
  const blocks=new ReceivedBlocks({maximumBytes:3});await blocks.put(cid,bytes);
  assert.equal(await blocks.has(cid),false);assert.deepEqual(blocks.snapshotBlocks(),[{cid:cid.toString(),bytes}]);
  await assert.rejects(blocks.put(cid,bytes),/download limit/);
});

await test('legacy missing graph fails before contributor/reservation when canonical import cannot prove the original root',async()=>{
  const copy=await fixture(), original=CID.createV1(0x55,await sha256.digest(copy.bytes)).toString();
  const ledger=new IpfsReservations({name:crypto.randomUUID(),indexedDB});let starts=0;
  const mesh=new BrowserIpfs({reservations:ledger,readBudget:()=>Promise.resolve(),createNode:()=>{starts++;return Promise.reject(new Error('Must not start'));}});
  await assert.rejects(Effect.runPromise(mesh.mirrorEffect({...copy,knownCid:original})),/original snapshot layout/);
  assert.equal(starts,0);assert.deepEqual(await ledger.list(),[]);
});

await test('canceled original-graph restore joins native writes and keeps recoverable ownership without a false pin',async()=>{
  const copy=await fixture(),cid=CID.createV1(0x55,await sha256.digest(copy.bytes)).toString(),dag=[{cid,bytes:copy.bytes}];
  const started=Promise.withResolvers<void>(),write=Promise.withResolvers<void>();
  const ledger=new IpfsReservations({name:crypto.randomUUID(),indexedDB});let pins=0,collections=0;
  const mesh=new BrowserIpfs({reservations:ledger,readBudget:()=>Promise.resolve(),consent:{get:()=>Promise.resolve(false),set:()=>Promise.resolve()},createNode:()=>Promise.resolve({
    restore:async()=>{started.resolve();await write.promise;},add:()=>Promise.reject(new Error('No reimport')),pin:()=>{pins++;return Promise.resolve();},unpin:()=>Promise.resolve(),isPinned:()=>Promise.resolve(false),collect:()=>{collections++;return Promise.resolve();},read:async function*(){yield await Promise.resolve(copy.bytes);},routes:()=>meshRoutes(),dial:()=>Promise.resolve(),close:()=>Promise.resolve()
  })});
  const abort=new AbortController();const pending=Effect.runPromise(mesh.mirrorEffect({...copy,knownCid:cid,dag}),{signal:abort.signal});
  const rejection=assert.rejects(pending);await started.promise;abort.abort();let joined=false;void rejection.then(()=>{joined=true;});
  await new Promise(setImmediate);assert.equal(joined,false);
  await assert.rejects(Effect.runPromise(mesh.forgetEffect(copy.blobHash)),/current mesh operation/);
  write.resolve();await rejection;assert.equal(pins,0);assert.equal((await ledger.list())[0]?.cid,cid);
  await Effect.runPromise(mesh.forgetEffect(copy.blobHash));assert.equal(collections,1);assert.deepEqual(await ledger.list(),[]);
});

await test('directory/symlink graph nodes cannot substitute article payload',async()=>{
  const copy=await fixture();
  for(const type of [1,4]){const bytes=encode({Data:new Uint8Array([8,type]),Links:[]}),cid=CID.createV1(0x70,await sha256.digest(bytes)).toString();await assert.rejects(validateSnapshotDag(cid,[{cid,bytes}],copy.bytes),/non-file/);}
});


await test('damaged auxiliary graph remains readable and removable without enabling contribution',async()=>{
  const copy=await fixture(),cid=CID.createV1(0x55,await sha256.digest(copy.bytes)).toString();
  const vault=new LocalVault({name:crypto.randomUUID(),indexedDB});await vault.saveRecord({...copy,knownCid:cid});
  await vault.store.update(rows=>rows.map(row=>({...row,dag:[{cid:'broken'}] as unknown as SnapshotBlock[]})));
  assert.equal((await vault.listSummaries()).length,1);
  const saved=await vault.getRecord(copy.blobHash);assert.deepEqual(saved?.bytes,copy.bytes);assert.equal(saved?.knownCid,cid);assert.equal(saved?.dag,undefined);
  assert.equal((await vault.listRecords()).length,1);await vault.deleteRecord(copy.blobHash);assert.deepEqual(await vault.listSummaries(),[]);
});

await test('retained original root cannot be replaced by another same-byte layout before writes',async()=>{
  const copy=await fixture(),cid=CID.createV1(0x55,await sha256.digest(copy.bytes)).toString();
  const ledger=new IpfsReservations({name:crypto.randomUUID(),indexedDB});await ledger.reserve(copy.blobHash,copy.size,cid);
  let starts=0;const mesh=new BrowserIpfs({reservations:ledger,readBudget:()=>Promise.resolve(),createNode:()=>{starts++;return Promise.reject(new Error('Must not start'));}});
  await assert.rejects(Effect.runPromise(mesh.mirrorEffect(copy)),/Conflicting original snapshot CID/);
  assert.equal(starts,0);assert.equal((await ledger.list())[0]?.cid,cid);
});
