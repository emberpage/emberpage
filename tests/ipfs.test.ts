import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Effect } from 'effect';
import { CID } from 'multiformats/cid';
import { createHeliaLight } from 'helia';
import { unixfs } from '@helia/unixfs';
import { fixedSize } from 'ipfs-unixfs-importer/chunker';
import { MemoryDatastore } from 'datastore-core';
import { MemoryBlockstore } from 'blockstore-core';
import { IDBDatastore } from 'datastore-idb';
import { sha256 } from 'multiformats/hashes/sha2';
import { encodeArticle } from '../src/domain/article.ts';
import { indexedDB } from 'fake-indexeddb';
import { IpfsReadBudget, IpfsReservations } from '../src/storage/ipfs.ts';
import { IndexedRecords } from '../src/storage/indexeddb.ts';
import { BrowserIpfs, ContributedBlocks, ReceivedBlocks, SnapshotPins } from '../src/transport/ipfs.ts';
import { meshRoutes as fixtureRoutes } from './mesh-fixture.ts';
import type { Listing } from '../src/domain/types.ts';

const meshRoutes = fixtureRoutes();
const copy = await encodeArticle({url: 'https://example.org/browser-ipfs', title: 'Explicit browser contribution', byline: 'Fixture',
  capturedAt: Date.now(), content: `<p>${'Original browser contribution observations for an archive. '.repeat(40)}</p>`});
const cid = CID.createV1(0x55, await sha256.digest(copy.bytes)).toString();
const entry: Listing = {id: 'fixture', pubkey: 'a'.repeat(64), createdAt: Date.now(), ...copy.article,
  cid, routes: meshRoutes, urlHash: copy.urlHash, contentHash: copy.contentHash, blobHash: copy.blobHash, size: copy.size};
function fixture({corrupt = false, oversized = false, routeFail = false, hang = false, timeoutMs = 60000} = {}) {
  const ledger = new IpfsReservations({name: crypto.randomUUID(), indexedDB});
  const trace: string[] = [], pins = new Set<string>();
  let enabled = false;
  const factory = (contributing: boolean, offline = false, download?: {maximumBytes: number; budget?: {remainingBytes: number}}) => {
    trace.push(offline ? 'maintenance' : contributing ? 'contributor' : 'reader');
    return Promise.resolve({
      add: (bytes: Uint8Array) => {trace.push('add'); assert.deepEqual(bytes, copy.bytes); return Promise.resolve(cid);},
      pin: (value: string) => {trace.push('pin'); pins.add(value); return Promise.resolve();},
      unpin: (value: string) => {trace.push('unpin'); pins.delete(value); return Promise.resolve();},
      isPinned: (value: string) => Promise.resolve(pins.has(value)),
      collect: () => {trace.push('collect'); return Promise.resolve();},
      routes: () => [...meshRoutes],
      dial: () => {trace.push('dial'); return routeFail ? Promise.reject(new Error('Unreachable')) : Promise.resolve();},
      read: async function* (_cid: string, signal: AbortSignal) {
        trace.push('read');
        if (routeFail) throw new Error('No contributing peer is reachable');
        if (hang) await new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), {once: true}));
        if (download?.budget) download.budget.remainingBytes -= copy.size;
        yield oversized ? new Uint8Array(copy.size + 1) : corrupt ? Uint8Array.from(copy.bytes, value => value ^ 1) : copy.bytes;
      },
      close: () => {trace.push('close'); return Promise.resolve();}
    });
  };
  const consent = {get: () => Promise.resolve(enabled), set: (value: boolean) => {enabled = value; return Promise.resolve();}};
  return {node: new BrowserIpfs({readBudget: () => Promise.resolve(), reservations: ledger, createNode: factory, consent, timeoutMs}), trace, pins, ledger, consent, factory};
}
await test('browser pins require an explicit action, verify exact bytes, retain durable accounting and enable serving', async () => {
  const {node, trace, ledger, consent} = fixture();
  await Effect.runPromise(node.resumeEffect());
  assert.deepEqual(trace, []);
  assert.deepEqual(await Effect.runPromise(node.mirrorEffect(copy)), {cid, uri: `ipfs://${cid}`, size: copy.size, routes: meshRoutes});
  assert.deepEqual(trace, ['contributor', 'add', 'pin']);
  assert.equal(await consent.get(), true);
  assert.equal((await ledger.list())[0]?.cid, cid);
  await Effect.runPromise(node.pauseEffect());
  assert.equal(await consent.get(), false);
  assert.equal((await ledger.list()).length, 1);
  assert.equal(trace.at(-1), 'close');
});
await test('browser reads use a separate disposable receive-only node and bind every listing field', async () => {
  const {node, trace, ledger, consent} = fixture();
  const budget = {remainingBytes: copy.size * 2};
  const downloaded = await Effect.runPromise(node.readEffect(entry, {budget}));
  assert.deepEqual(downloaded.article, copy.article);
  assert.equal(downloaded.knownCid, entry.cid);
  assert.equal(budget.remainingBytes, copy.size);
  assert.deepEqual(trace, ['reader','dial','read','close']);
  assert.deepEqual(await ledger.list(), []);
  assert.equal(await consent.get(), false);
  for (const extras of [{title: 'forged'}, {byline: 'forged'}, {capturedAt: entry.capturedAt + 1}, {url: 'https://foreign.example'},
    {urlHash: 'f'.repeat(64)}, {contentHash: 'f'.repeat(64)}])
    await assert.rejects(Effect.runPromise(node.readEffect({...entry, ...extras})), /does not match/);
});
await test('browser reads reject corrupt bytes, oversize output, invalid peer routes and download budget exhaustion', async () => {
  for (const options of [{corrupt: true}, {oversized: true}, {routeFail: true}]) {
    const {node, trace} = fixture(options);
    await assert.rejects(Effect.runPromise(node.readEffect(entry)), /integrity|hash|declared file size|reachable/i);
    assert.equal(trace.at(-1), 'close');
  }
  const {node, trace} = fixture();
  await assert.rejects(Effect.runPromise(node.readEffect({...entry, cid: 'invalid'})), /Invalid article file/);
  await assert.rejects(Effect.runPromise(node.readEffect(entry, {routes: ['http://127.0.0.1']})), /Invalid mesh/);
  await assert.rejects(Effect.runPromise(node.readEffect(entry, {budget: {remainingBytes: copy.size - 1}})), /download limit/);
  assert.deepEqual(trace, []);
});
await test('browser read timeout closes its node and identical pin requests coalesce', async () => {
  const {node, trace} = fixture({hang: true, timeoutMs: 10});
  await assert.rejects(Effect.runPromise(node.readEffect(entry)), /timed out/);
  assert.equal(trace.at(-1), 'close');
  const pinned = fixture();
  const [a, b] = await Promise.all([Effect.runPromise(pinned.node.mirrorEffect(copy)), Effect.runPromise(pinned.node.mirrorEffect(copy))]);
  assert.deepEqual(a, b);
  assert.equal(pinned.trace.filter(value => value === 'pin').length, 1);
});
await test('explicit removal and clear unpin only this extension ledger and recover quotas', async () => {
  const {node, ledger, pins, trace} = fixture();
  await Effect.runPromise(node.mirrorEffect(copy));
  await Effect.runPromise(node.forgetEffect('f'.repeat(64)));
  assert.equal(pins.size, 1);
  await Effect.runPromise(node.forgetEffect(copy.blobHash));
  assert.equal(pins.size, 0);
  assert.deepEqual(await ledger.list(), []);
  assert.ok(trace.includes('collect'));
  await Effect.runPromise(node.mirrorEffect(copy));
  await Effect.runPromise(node.clearEffect());
  assert.equal(pins.size, 0);
  assert.equal(trace.at(-1), 'close');
});
await test('quota failure leaves the private article untouched and never starts a browser node', async () => {
  const {node, trace, ledger} = fixture();
  for (let n=1;n<=100;n++) await ledger.reserve(n.toString(16).padStart(64, '0'),1);
  await assert.rejects(Effect.runPromise(node.mirrorEffect(copy)), /limit is full/);
  assert.deepEqual(trace, []);
  assert.equal(copy.bytes.length, copy.size);
});

await test('a stale persisted-consent read cannot restart serving after Pause', async () => {
  const {ledger, factory, trace} = fixture();
  const {promise, resolve} = Promise.withResolvers<boolean>();
  const node = new BrowserIpfs({readBudget: () => Promise.resolve(), reservations: ledger, createNode: factory, consent: {get: () => promise, set: () => Promise.resolve()}});
  const resume = Effect.runPromise(node.resumeEffect());
  await Effect.runPromise(node.pauseEffect());
  resolve(true);
  await resume;
  assert.deepEqual(trace, []);
});
await test('removing a paused contribution uses only offline maintenance and keeps serving disabled', async () => {
  const {node, trace, consent, ledger} = fixture();
  await Effect.runPromise(node.mirrorEffect(copy));
  await Effect.runPromise(node.pauseEffect());
  trace.length = 0;
  await Effect.runPromise(node.forgetEffect(copy.blobHash));
  assert.deepEqual(trace, ['maintenance','unpin','collect','close']);
  assert.equal(await consent.get(), false);
  assert.deepEqual(await ledger.list(), []);
});

await test('removing one contribution preserves the live publisher and routes for other retained copies', async () => {
  const {node, ledger, trace, consent} = fixture();
  await Effect.runPromise(node.mirrorEffect(copy));
  await ledger.reserve('f'.repeat(64), 1, cid);
  trace.length = 0;
  await Effect.runPromise(node.forgetEffect(copy.blobHash));
  assert.deepEqual(trace, ['unpin', 'collect']);
  assert.equal((await ledger.list()).length, 1);
  assert.equal(await consent.get(), true);
});

await test('cancelled removal holds its guard until native unpin settles, so a new pin cannot be erased later', async () => {
  const f = fixture();
  const {promise: started, resolve: ready} = Promise.withResolvers<void>();
  const {promise: finish, resolve: finishUnpin} = Promise.withResolvers<void>();
  const node = new BrowserIpfs({readBudget: () => Promise.resolve(), reservations: f.ledger, consent: f.consent, createNode: async (contributing, offline, download) => {
    const session = await f.factory(contributing, offline, download);
    return {...session, unpin: async (value: string) => {ready(); await finish; await session.unpin(value);}};
  }});
  await Effect.runPromise(node.mirrorEffect(copy));
  const controller = new AbortController();
  const removal = Effect.runPromise(node.forgetEffect(copy.blobHash), {signal: controller.signal});
  const rejected = assert.rejects(removal);
  await started;
  controller.abort();
  await assert.rejects(Effect.runPromise(node.mirrorEffect(copy)), /Wait for/);
  finishUnpin();
  await rejected;
  assert.equal(f.pins.size, 0);
  await Effect.runPromise(node.mirrorEffect(copy));
  assert.equal(f.pins.size, 1);
});
await test('clear collects orphaned blocks even when no pin reservation remains', async () => {
  const {node, ledger, trace} = fixture();
  await Effect.runPromise(node.clearEffect());
  assert.deepEqual(await ledger.list(), []);
  assert.deepEqual(trace, ['maintenance','collect','close']);
});
await test('receive-only factory receives an independent block limit including bounded DAG metadata', async () => {
  const f = fixture();
  const budget = {remainingBytes: copy.size * 2};
  const node = new BrowserIpfs({readBudget: () => Promise.resolve(), reservations: f.ledger, consent: f.consent, createNode: (contributing, offline, limit) => {
    if (!contributing) {
      assert.equal(limit?.maximumBytes, copy.size + 65536);
      assert.equal(limit?.budget, budget);
    }
    return f.factory(contributing, offline, limit);
  }});
  await Effect.runPromise(node.readEffect(entry, {budget}));
  assert.equal(budget.remainingBytes, copy.size);
});

await test('parallel contributed-block writes cannot exceed the exact persistent 32 MiB cap', async () => {
  const store = new ContributedBlocks('quota-' + crypto.randomUUID());
  await store.open();
  try {
    for (let n=0;n<16;n++) {
      const bytes = new Uint8Array((n===15 ? 1 : 2)*1024*1024).fill(n);
      await store.put(CID.createV1(0x55, await sha256.digest(bytes)), bytes);
    }
    const writes = await Promise.allSettled([16,17].map(async n => {
      const bytes = new Uint8Array(1024*1024).fill(n);
      return store.put(CID.createV1(0x55, await sha256.digest(bytes)), bytes);
    }));
    assert.equal(writes.filter(write => write.status==='fulfilled').length, 1);
    assert.equal(writes.filter(write => write.status==='rejected').length, 1);
    let total=0;
    for await(const pair of store.getAll()) for await(const bytes of pair.bytes) total += bytes.length;
    assert.equal(total, 32*1024*1024);
  } finally {await store.close(); await store.destroy();}
});
await test('duplicate multihashes count once and ordered deletion recovers the exact block quota', async () => {
  const store = new ContributedBlocks('duplicates-' + crypto.randomUUID());
  await store.open();
  try {
    const bytes = new Uint8Array(2 * 1024 * 1024).fill(100);
    const digest = await sha256.digest(bytes);
    const key = CID.createV1(0x55, digest);
    const alias = CID.createV1(0x70, digest);
    const {promise: entered, resolve: enter} = Promise.withResolvers<void>();
    const {promise: finish, resolve: release} = Promise.withResolvers<void>();
    const first = store.put(key, (async function*() {enter(); await finish; yield bytes;})());
    await entered;
    const duplicate = store.put(alias, bytes);
    release();
    await Promise.all([first, duplicate]);
    for (let n = 0; n < 15; n++) {
      const other = new Uint8Array(2 * 1024 * 1024).fill(n);
      await store.put(CID.createV1(0x55, await sha256.digest(other)), other);
    }
    await Promise.all([store.delete(key), store.delete(alias)]);
    const replacement = new Uint8Array(2 * 1024 * 1024).fill(101);
    await store.put(CID.createV1(0x55, await sha256.digest(replacement)), replacement);
    const excess = new Uint8Array(1).fill(102);
    await assert.rejects(store.put(CID.createV1(0x55, await sha256.digest(excess)), excess), /storage limit/);
    let total = 0;
    for await (const pair of store.getAll()) for await (const block of pair.bytes) total += block.length;
    assert.equal(total, 32 * 1024 * 1024);
  } finally {await store.close(); await store.destroy();}
});
await test('queued block mutation survives failed input and canceled writes, and delete follows an active put', async () => {
  const store = new ContributedBlocks('ordering-' + crypto.randomUUID());
  await store.open();
  try {
    const bytes = new Uint8Array([1, 2, 3]);
    const key = CID.createV1(0x55, await sha256.digest(bytes));
    const {promise: entered, resolve: enter} = Promise.withResolvers<void>();
    const {promise: finish, resolve: release} = Promise.withResolvers<void>();
    const first = store.put(key, (async function*() {enter(); await finish; yield bytes;})());
    await entered;
    const controller = new AbortController();
    const canceled = assert.rejects(store.put(key, bytes, {signal: controller.signal}), /abort/i);
    const removal = store.delete(key);
    controller.abort();
    release();
    await Promise.all([first, canceled, removal]);
    assert.equal(await store.has(key), false);
    await assert.rejects(store.put(key, (function*() {yield bytes; throw new Error('broken input');})()), /broken input/);
    await store.put(key, bytes);
    assert.equal(await store.has(key), true);
  } finally {await store.close(); await store.destroy();}
});
await test('receive-only blocks enforce requested-network byte caps and never become serveable', async () => {
  const budget = {remainingBytes: 20};
  const store = new ReceivedBlocks({maximumBytes: 10, budget});
  const bytes = new Uint8Array(6);
  const key = CID.createV1(0x55, await sha256.digest(bytes));
  await store.put(key, bytes);
  assert.equal(await store.has(key), false);
  assert.equal(budget.remainingBytes, 14);
  await assert.rejects(store.put(key, bytes), /block download limit/);
  const scarce = new ReceivedBlocks({maximumBytes:20, budget:{remainingBytes:5}});
  await assert.rejects(scarce.put(key, bytes), /search reached its download limit/);
});

await test('contributed read quota survives reconstruction and expires only after its durable hourly window', async () => {
  const name = 'read-quota-' + crypto.randomUUID();
  let now = 10000;
  const options = {name, indexedDB, now: () => now,
    wait: (milliseconds: number) => {now += milliseconds; return Promise.resolve();}};
  const first = new IpfsReadBudget(options);
  for (let n = 0; n < 32; n++) await first.take(2 * 1024 * 1024);
  const reopened = new IpfsReadBudget(options);
  await assert.rejects(reopened.take(1), /hourly bandwidth limit/);
  now = 9999;
  await assert.rejects(reopened.take(1), /hourly bandwidth limit/);
  now = 10000 + 3600000;
  await reopened.take(256 * 1024);
  assert.equal(now, 10000 + 3600000 + 1000);
});

await test('independent read-budget instances atomically share pacing and reject an excessive backlog', async () => {
  const name = 'read-pacing-' + crypto.randomUUID();
  const waits: number[] = [];
  const options = {name, indexedDB, now: () => 10000,
    wait: (milliseconds: number) => {waits.push(milliseconds); return Promise.resolve();}};
  const results = await Promise.allSettled(Array.from({length: 10}, () => new IpfsReadBudget(options).take(256 * 1024)));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 8);
  assert.equal(results.filter(result => result.status === 'rejected').length, 2);
  assert.deepEqual(waits.toSorted((a, b) => a - b), [1000, 2000, 3000, 4000, 5000, 6000, 7000, 8000]);
});

await test('canceled block reads release no bytes and retain their conservative durable debit', async () => {
  const name = 'read-cancel-' + crypto.randomUUID();
  let now = 10000;
  const controller = new AbortController();
  const {promise: entered, resolve: enter} = Promise.withResolvers<void>();
  const budget = new IpfsReadBudget({name, indexedDB, now: () => now,
    wait: (_milliseconds, signal) => {enter(); return Effect.runPromise(Effect.never, {signal});}});
  const store = new ContributedBlocks('read-block-' + crypto.randomUUID(), (bytes, signal) => budget.take(bytes, signal));
  await store.open();
  try {
    const bytes = new Uint8Array(256 * 1024);
    const key = CID.createV1(0x55, await sha256.digest(bytes));
    await store.put(key, bytes);
    const read = store.get(key, {signal: controller.signal}).next();
    const rejected = assert.rejects(read, /interrupt|abort/i);
    await entered;
    controller.abort();
    await rejected;
    now += 1000;
    const reopened = new IpfsReadBudget({name, indexedDB, now: () => now,
      wait: (milliseconds: number) => {now += milliseconds; return Promise.resolve();}});
    for (let n = 0; n < 31; n++) await reopened.take(2 * 1024 * 1024);
    for (let n = 0; n < 7; n++) await reopened.take(256 * 1024);
    await assert.rejects(reopened.take(1), /hourly bandwidth limit/);
    await store.delete(key);
    assert.equal(await store.has(key), false);
  } finally {await store.close(); await store.destroy();}
});

await test('pre-canceled and invalid block reads do not reserve a pacing slot', async () => {
  const waits: number[] = [];
  const budget = new IpfsReadBudget({name: 'read-invalid-' + crypto.randomUUID(), indexedDB, now: () => 10000,
    wait: (milliseconds: number) => {waits.push(milliseconds); return Promise.resolve();}});
  await assert.rejects(budget.take(256 * 1024, AbortSignal.abort()), /abort/i);
  for (const value of [-1, 0, Number.NaN, 0.5, 2 * 1024 * 1024 + 1]) await assert.rejects(budget.take(value));
  await budget.take(256 * 1024);
  assert.deepEqual(waits, [1000]);
});

await test('corrupted durable read accounting fails closed without releasing bytes or resetting the quota', async () => {
  const name = 'read-corrupt-' + crypto.randomUUID();
  const records = new IndexedRecords({name, indexedDB});
  const corrupted = {id: 'reads', windowStartedAt: 10000, usedBytes: -1, availableAt: 10000};
  await records.update(() => [corrupted]);
  let released = false;
  const budget = new IpfsReadBudget({name, indexedDB, now: () => 10000,
    wait: () => {released = true; return Promise.resolve();}});
  await assert.rejects(budget.take(1));
  assert.equal(released, false);
  assert.deepEqual(await records.get('reads'), corrupted);
});

await test('failed imports retain cleanup reservations until explicit removal collects partial blocks', async () => {
  const f = fixture();
  const store = new ContributedBlocks('failed-import-' + crypto.randomUUID());
  await store.open();
  const chunk = new Uint8Array([4, 5, 6]);
  const key = CID.createV1(0x55, await sha256.digest(chunk));
  const node = new BrowserIpfs({readBudget: () => Promise.resolve(), reservations: f.ledger, consent: f.consent, createNode: async (contributing, offline, limit) => {
    const session = await f.factory(contributing, offline, limit);
    return {...session, add: async () => {await store.put(key, chunk); throw new Error('Import interrupted after a block write');},
      collect: async () => {await store.delete(key); f.trace.push('collect');}};
  }});
  try {
    await assert.rejects(Effect.runPromise(node.mirrorEffect(copy)), /Import interrupted/);
    assert.equal(await store.has(key), true);
    assert.equal((await f.ledger.list())[0]?.blobHash, copy.blobHash);
    assert.equal(await f.consent.get(), false);
    await Effect.runPromise(node.pauseEffect());
    await Effect.runPromise(node.forgetEffect(copy.blobHash));
    assert.equal(await store.has(key), false);
    assert.deepEqual(await f.ledger.list(), []);
    assert.ok(f.trace.includes('maintenance'));
  } finally {await store.close(); await store.destroy();}
});
await test('canceled import holds the mutation guard until native writes settle and remains removable', async () => {
  const f = fixture();
  const {promise: started, resolve: ready} = Promise.withResolvers<void>();
  const {promise: finish, resolve: finishImport} = Promise.withResolvers<void>();
  const node = new BrowserIpfs({readBudget: () => Promise.resolve(), reservations: f.ledger, consent: f.consent, createNode: async (contributing, offline, limit) => {
    const session = await f.factory(contributing, offline, limit);
    return {...session, add: async () => {ready(); await finish; return cid;}};
  }});
  const controller = new AbortController();
  const importResult = Effect.runPromise(node.mirrorEffect(copy), {signal: controller.signal});
  const rejected = assert.rejects(importResult);
  await started; controller.abort();
  await assert.rejects(Effect.runPromise(node.forgetEffect(copy.blobHash)), /Wait for/);
  await assert.rejects(Effect.runPromise(node.pauseEffect()), /Wait for/);
  finishImport(); await rejected;
  assert.equal((await f.ledger.list()).length, 1);
  await Effect.runPromise(node.forgetEffect(copy.blobHash));
  assert.deepEqual(await f.ledger.list(), []);
});
await test('node startup failure releases an unused reservation without starting an import', async () => {
  const f = fixture();
  const node = new BrowserIpfs({readBudget: () => Promise.resolve(), reservations: f.ledger, consent: f.consent, createNode: () => Promise.reject(new Error('Startup failed'))});
  await assert.rejects(Effect.runPromise(node.mirrorEffect(copy)), /Startup failed/);
  assert.deepEqual(await f.ledger.list(), []);
});

await test('native pin walks and collection remain possible after serving exhaustion without bypassing remote reads', async () => {
  let metered = 0, fetched = 0, announced = 0;
  let exhausted = true;
  const blocks = new ContributedBlocks('native-read-quota-' + crypto.randomUUID(), () => {
    if (!exhausted) return Promise.resolve();
    metered++;
    return Promise.reject(new Error('Mesh block reads reached their hourly bandwidth limit.'));
  });
  await blocks.open();
  const node = createHeliaLight({blockstore: blocks, datastore: new MemoryDatastore(), routers: []});
  await node.start();
  try {
    const fs = unixfs(node);
    const first = new Uint8Array(600000).fill(7);
    const second = first.slice(); second[second.length - 1] = 8;
    const options = {cidVersion: 1 as const, rawLeaves: true, chunker: fixedSize({chunkSize: 262144})};
    const a = await fs.addBytes(first, options), b = await fs.addBytes(second, options);
    const pins = new SnapshotPins(blocks.localPins(node.datastore));
    node.addBlockBroker({name: 'unexpected-network', retrieve: () => {fetched++; return Promise.reject(new Error('Unexpected network fetch'));},
      announce: () => {announced++; return Promise.resolve();}});
    await pins.pin(a.toString(), new AbortController().signal);
    await pins.pin(b.toString(), new AbortController().signal);
    assert.equal(metered, 0);
    await assert.rejects(blocks.get(a).next(), /hourly bandwidth limit/);
    await assert.rejects(blocks.get(a, {signal: new AbortController().signal}).next(), /hourly bandwidth limit/);
    await pins.unpin(a.toString());
    await node.gc();
    assert.equal(await pins.isPinned(b.toString()), true);
    const chunks = [];
    exhausted = false;
    for await (const chunk of fs.cat(b)) chunks.push(chunk);
    exhausted = true;
    assert.deepEqual(Buffer.concat(chunks), Buffer.from(second));
    await pins.unpin(b.toString());
    await node.gc();
    let remaining = 0;
    for await (const pair of blocks.getAll()) {void pair; remaining++;}
    assert.equal(remaining, 0);
    assert.equal(metered, 2);
    const missing = CID.createV1(0x55, await sha256.digest(new Uint8Array([99])));
    await assert.rejects(async () => blocks.localRead(missing).next(), /not found/i);
    assert.equal(fetched, 0);
    assert.equal(announced, 0);
  } finally {await node.stop(); await blocks.close(); await blocks.destroy();}
});

await test('native root pins accept repeated explicit contribution and repair incomplete removal', async () => {
  const blocks = new ContributedBlocks('native-pins-' + crypto.randomUUID());
  await blocks.open();
  const node = createHeliaLight({blockstore: blocks, datastore: new MemoryDatastore(), routers: []});
  await node.start();
  try {
    const root = await unixfs(node).addBytes(new Uint8Array(300000).fill(7));
    const pins = new SnapshotPins(node.pins);
    await pins.pin(root.toString(), new AbortController().signal);
    await pins.pin(root.toString(), new AbortController().signal);
    await pins.unpin(root.toString());
    const partial = node.pins.add(root);
    assert.equal((await partial.next()).done, false);
    await partial.return();
    await assert.rejects(node.pins.get(root), {name: 'NotFoundError'});
    assert.equal(await pins.isPinned(root.toString()), true);
    await pins.unpin(root.toString());
    await node.gc();
    assert.equal(await blocks.has(root), false);
    assert.equal(await pins.isPinned(root.toString()), false);
  } finally {await node.stop(); await blocks.close(); await blocks.destroy();}
});

await test('missing native root and descendant reject once, and restoring exact blocks repairs partial pin ownership', {timeout: 2000}, async () => {
  for (const missingChild of [false, true]) {
    const blocks = new MemoryBlockstore();
    const node = createHeliaLight({blockstore: blocks, datastore: new MemoryDatastore(), routers: []});
    const bytes = new Uint8Array(missingChild ? 600000 : 3).fill(7);
    const fs = unixfs(node);
    const options = {cidVersion: 1 as const, rawLeaves: true, chunker: fixedSize({chunkSize: 262144})};
    const root = await fs.addBytes(bytes, options);
    if (missingChild) {
      for await (const pair of blocks.getAll()) if (pair.cid.code === 0x55) {await blocks.delete(pair.cid); break;}
    } else await blocks.delete(root);
    const pins = new SnapshotPins(node.pins);
    await assert.rejects(pins.pin(root.toString(), new AbortController().signal), /No block brokers/);
    await assert.rejects(node.pins.get(root), /not found/i);
    assert.equal((await fs.addBytes(bytes, options)).toString(), root.toString());
    await pins.pin(root.toString(), new AbortController().signal);
    await pins.unpin(root.toString());
    await node.gc();
    let remaining = 0;
    for await (const pair of blocks.getAll()) {void pair; remaining++;}
    assert.equal(remaining, 0);
  }
});

await test('synchronous native walker read failure retains its exact error without a detached rejection', {timeout: 2000}, async () => {
  const failure = new Error('Synchronous fixture block failure');
  class FailingBlocks extends MemoryBlockstore {
    override get(): never {throw failure;}
  }
  const blocks = new FailingBlocks();
  const bytes = new Uint8Array([1]);
  const root = CID.createV1(0x55, await sha256.digest(bytes));
  await blocks.put(root, bytes);
  const node = createHeliaLight({blockstore: blocks, datastore: new MemoryDatastore(), routers: []});
  await assert.rejects(async () => {for await (const cid of node.pins.add(root)) void cid;}, error => error === failure);
});

await test('aborting a native walker blocked on a read rejects cleanly and a later pin remains usable', {timeout: 2000}, async () => {
  const {promise: entered, resolve: enter} = Promise.withResolvers<void>();
  let blocking = true;
  class BlockingBlocks extends MemoryBlockstore {
    override async *get(...args: Parameters<MemoryBlockstore['get']>) {
      if (blocking) {
        enter();
        const signal = args[1]?.signal;
        if (!signal) throw new Error('Missing native walker signal');
        await new Promise<void>((_resolve, reject) => {
          signal.throwIfAborted();
          signal.addEventListener('abort', () => reject(new Error('Fixture read aborted')), {once: true});
        });
      }
      yield* super.get(...args);
    }
  }
  const blocks = new BlockingBlocks();
  const bytes = new Uint8Array([1]);
  const root = CID.createV1(0x55, await sha256.digest(bytes));
  await blocks.put(root, bytes);
  const node = createHeliaLight({blockstore: blocks, datastore: new MemoryDatastore(), routers: []});
  const controller = new AbortController();
  const rejected = assert.rejects(async () => {for await (const cid of node.pins.add(root, {signal: controller.signal})) void cid;}, /abort/i);
  await entered;
  controller.abort();
  await rejected;
  blocking = false;
  const pins = new SnapshotPins(node.pins);
  await pins.pin(root.toString(), new AbortController().signal);
  await pins.unpin(root.toString());
  await node.gc();
  assert.equal(await blocks.has(root), false);
});

await test('early native pin iterator return has no detached error and its partial marks remain recoverable', {timeout: 2000}, async () => {
  const blocks = new MemoryBlockstore();
  const node = createHeliaLight({blockstore: blocks, datastore: new MemoryDatastore(), routers: []});
  const root = await unixfs(node).addBytes(new Uint8Array(600000).fill(7), {
    cidVersion: 1, rawLeaves: true, chunker: fixedSize({chunkSize: 262144})
  });
  const partial = node.pins.add(root);
  assert.equal((await partial.next()).done, false);
  await partial.return();
  const pins = new SnapshotPins(node.pins);
  await pins.pin(root.toString(), new AbortController().signal);
  await pins.unpin(root.toString());
  await node.gc();
  let remaining = 0;
  for await (const pair of blocks.getAll()) {void pair; remaining++;}
  assert.equal(remaining, 0);
});
await test('canceled pin holds the mutation guard until native pin writes settle', async () => {
  const f = fixture();
  const {promise: started, resolve: ready} = Promise.withResolvers<void>();
  const {promise: finish, resolve: finishPin} = Promise.withResolvers<void>();
  const node = new BrowserIpfs({readBudget: () => Promise.resolve(), reservations: f.ledger, consent: f.consent, createNode: async (contributing, offline, limit) => {
    const session = await f.factory(contributing, offline, limit);
    return {...session, pin: async (value: string) => {ready(); await finish; await session.pin(value);}};
  }});
  const controller = new AbortController();
  const pinResult = Effect.runPromise(node.mirrorEffect(copy), {signal: controller.signal});
  const rejected = assert.rejects(pinResult);
  try {
    await started; controller.abort();
    await assert.rejects(Effect.runPromise(node.forgetEffect(copy.blobHash)), /Wait for/);
    await assert.rejects(Effect.runPromise(node.pauseEffect()), /Wait for/);
  } finally {finishPin(); await rejected;}
  assert.equal((await f.ledger.list()).length, 1);
  await Effect.runPromise(node.forgetEffect(copy.blobHash));
  assert.deepEqual(await f.ledger.list(), []);
});

await test('native IndexedDB pin commits finish before canceled mesh cleanup starts', async () => {
  const f = fixture();
  const blocks = new ContributedBlocks('pin-commit-blocks-' + crypto.randomUUID());
  const datastore = new IDBDatastore('pin-commit-metadata-' + crypto.randomUUID());
  await blocks.open(); await datastore.open();
  const storage = createHeliaLight({blockstore: blocks, datastore, routers: []});
  await storage.start();
  const pins = new SnapshotPins(storage.pins), fs = unixfs(storage);
  const {promise: started, resolve: ready} = Promise.withResolvers<void>();
  const {promise: finish, resolve: finishPin} = Promise.withResolvers<void>();
  const put = datastore.put.bind(datastore);
  let entered = false, writeSignal: AbortSignal | undefined;
  datastore.put = async (...args: Parameters<IDBDatastore['put']>) => {
    const result = await put(...args);
    if (!entered && args[0].toString().startsWith('/pinned-block/')) {
      entered = true; writeSignal = args[2]?.signal; ready(); await finish;
    }
    return result;
  };
  const node = new BrowserIpfs({readBudget: () => Promise.resolve(), reservations: f.ledger, consent: f.consent, createNode: async (contributing, offline, limit) => {
    const session = await f.factory(contributing, offline, limit);
    return {...session, add: async (bytes: Uint8Array) => (await fs.addBytes(bytes)).toString(),
      pin: (value: string, signal: AbortSignal) => pins.pin(value, signal),
      unpin: (value: string) => pins.unpin(value), isPinned: (value: string) => pins.isPinned(value), collect: () => storage.gc()};
  }});
  const controller = new AbortController();
  const operation = Effect.runPromise(node.mirrorEffect(copy), {signal: controller.signal});
  const rejected = assert.rejects(operation);
  try {
    await started; controller.abort();
    assert.equal(writeSignal, undefined, 'Native pin metadata must not race IDB transactions against caller cancellation');
    await assert.rejects(Effect.runPromise(node.forgetEffect(copy.blobHash)), /Wait for/);
  } finally {finishPin(); await rejected;}
  try {
    const record = (await f.ledger.list())[0]; assert(record?.cid);
    await storage.pins.get(CID.parse(record.cid));
    await Effect.runPromise(node.forgetEffect(copy.blobHash));
    assert.deepEqual(await f.ledger.list(), []);
    assert.equal(await blocks.has(CID.parse(record.cid)), false);
  } finally {await storage.stop(); await blocks.close(); await datastore.close(); await blocks.destroy(); await datastore.destroy();}
});

await test('shared native blocks survive removing, re-pinning and removing another snapshot', async () => {
  const blocks = new ContributedBlocks('shared-pins-' + crypto.randomUUID());
  await blocks.open();
  const node = createHeliaLight({blockstore: blocks, datastore: new MemoryDatastore(), routers: []});
  await node.start();
  try {
    const fs = unixfs(node), pins = new SnapshotPins(node.pins);
    for (const repeatedLeaf of [false, true]) {
    const a = new Uint8Array(524288).fill(13); if (!repeatedLeaf) a.fill(17, 262144);
    const b = a.slice(); b.fill(29, 262144);
    const rootA = await fs.addBytes(a, {rawLeaves: true, chunker: fixedSize({chunkSize: 262144})});
    const rootB = await fs.addBytes(b, {rawLeaves: true, chunker: fixedSize({chunkSize: 262144})});
    assert.notEqual(rootA.toString(), rootB.toString());
    const signal = new AbortController().signal;
    await pins.pin(rootA.toString(), signal); await pins.pin(rootB.toString(), signal);
    await pins.unpin(rootA.toString()); await pins.pin(rootA.toString(), signal);
    await pins.unpin(rootB.toString()); await node.gc();
    const chunks: Uint8Array[] = [];
    for await (const chunk of fs.cat(rootA)) chunks.push(chunk);
    assert.deepEqual(Buffer.concat(chunks), Buffer.from(a));
    await pins.unpin(rootA.toString()); await node.gc();
    let remaining = 0; for await (const block of blocks.getAll()) {void block; remaining++;}
    assert.equal(remaining, 0);
    }
  } finally {await node.stop(); await blocks.close(); await blocks.destroy();}
});

await test('reset joins canceled native pin writes before closing or destroying derived storage', {timeout: 3000}, async () => {
  const f = fixture();
  const {promise: entered, resolve: enter} = Promise.withResolvers<void>();
  const {promise: finish, resolve: release} = Promise.withResolvers<void>();
  const node = new BrowserIpfs({reservations: f.ledger, consent: f.consent, readBudget: () => Promise.resolve(),
    resetStorage: () => {f.trace.push('reset-storage'); f.pins.clear(); return Promise.resolve();},
    createNode: async (contributing, offline, limit) => {
      const session = await f.factory(contributing, offline, limit);
      return {...session, pin: async (value, signal) => {void signal; enter(); await finish; await session.pin(value);}};
    }});
  const pinController = new AbortController();
  const pin = Effect.runPromise(node.mirrorEffect(copy), {signal: pinController.signal});
  const pinRejected = assert.rejects(pin);
  await entered;
  pinController.abort();
  const resetController = new AbortController();
  const resetting = Effect.runPromise(node.resetEffect(), {signal: resetController.signal});
  const resetRejected = assert.rejects(resetting);
  resetController.abort();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(f.trace.includes('close'), false);
  assert.equal(f.trace.includes('reset-storage'), false);
  await assert.rejects(Effect.runPromise(node.mirrorEffect(copy)), /Wait for/);
  release();
  await Promise.all([pinRejected, resetRejected]);
  assert.ok(f.trace.indexOf('pin') < f.trace.indexOf('close'));
  assert.ok(f.trace.indexOf('close') < f.trace.indexOf('reset-storage'));
  assert.deepEqual(await f.ledger.list(), []);
  assert.equal(await f.consent.get(), false);
  await Effect.runPromise(node.resumeEffect());
  assert.equal(f.trace.at(-1), 'reset-storage');
});

await test('failed reset close retains the publisher handle; partial storage failure retains the ledger for retry', async () => {
  const f = fixture();
  let closes = 0, resets = 0;
  const node = new BrowserIpfs({reservations: f.ledger, consent: f.consent, readBudget: () => Promise.resolve(),
    resetStorage: () => {
      resets++;
      if (resets === 1) return Promise.reject(new Error('Node store deletion failed after block deletion'));
      f.pins.clear(); return Promise.resolve();
    }, createNode: async (contributing, offline, limit) => {
      const session = await f.factory(contributing, offline, limit);
      return {...session, close: async () => {closes++; if (closes === 1) throw new Error('Stop failed'); await session.close();}};
    }});
  await Effect.runPromise(node.mirrorEffect(copy));
  await assert.rejects(Effect.runPromise(node.resetEffect()), /Stop failed/);
  assert.equal(resets, 0);
  assert.equal((await f.ledger.list()).length, 1);
  assert.equal(await f.consent.get(), false);
  await assert.rejects(Effect.runPromise(node.resetEffect()), /Node store deletion failed/);
  assert.equal(closes, 2);
  assert.equal((await f.ledger.list()).length, 1);
  await Effect.runPromise(node.resetEffect());
  assert.equal(resets, 2);
  assert.equal(closes, 2);
  assert.deepEqual(await f.ledger.list(), []);
});

await test('reset joins a stale consent write and stops obsolete route discovery without restarting contribution', {timeout: 3000}, async () => {
  const f = fixture();
  const {promise: entered, resolve: enter} = Promise.withResolvers<void>();
  const {promise: finish, resolve: release} = Promise.withResolvers<void>();
  let enabled = false;
  const consent = {get: () => Promise.resolve(enabled), set: async (value: boolean) => {
    if (value) {enter(); await finish;}
    enabled = value;
  }};
  const node = new BrowserIpfs({reservations: f.ledger, consent, readBudget: () => Promise.resolve(),
    resetStorage: () => Promise.resolve(), createNode: async (contributing, offline, limit) => ({
      ...await f.factory(contributing, offline, limit), routes: () => []
    })});
  const pin = assert.rejects(Effect.runPromise(node.mirrorEffect(copy)), /Contribution stopped/);
  await entered;
  const resetting = Effect.runPromise(node.resetEffect());
  await new Promise(resolve => setTimeout(resolve, 10));
  release();
  await Promise.all([pin, resetting]);
  assert.equal(enabled, false);
  assert.deepEqual(await f.ledger.list(), []);
  await Effect.runPromise(node.resumeEffect());
  assert.equal(f.trace.filter(value => value === 'contributor').length, 1);
});

await test('local block recount remains available when serving quota is exhausted', async () => {
  const name = 'recount-exhausted-' + crypto.randomUUID();
  const first = new ContributedBlocks(name);
  await first.open();
  const bytes = new Uint8Array([7]);
  const key = CID.createV1(0x55, await sha256.digest(bytes));
  await first.put(key, bytes);
  await first.close();
  const reopened = new ContributedBlocks(name, () => Promise.reject(new Error('Serving quota exhausted')));
  await reopened.open();
  try {
    await assert.rejects(reopened.get(key).next(), /Serving quota exhausted/);
    await reopened.delete(key);
    assert.equal(await reopened.has(key), false);
  } finally {await reopened.close(); await reopened.destroy();}
});

await test('native damaged-DAG reset removes only derived mesh stores and preserves archives and durable traffic debit', {timeout: 5000}, async () => {
  const blocks = new ContributedBlocks('emberpage-mesh-blocks-v1');
  const datastore = new IDBDatastore('emberpage-mesh-node-v1');
  await blocks.open(); await datastore.open();
  const storage = createHeliaLight({blockstore: blocks, datastore, routers: []});
  await storage.start();
  const fs = unixfs(storage), pins = new SnapshotPins(blocks.localPins(datastore));
  const bytes = new Uint8Array(600000).fill(7);
  const root = await fs.addBytes(bytes, {cidVersion: 1, rawLeaves: true, chunker: fixedSize({chunkSize: 262144})});
  await pins.pin(root.toString(), new AbortController().signal);
  for await (const pair of blocks.getAll()) if (pair.cid.code === 0x55) {await blocks.delete(pair.cid); break;}
  const f = fixture();
  await f.ledger.reserve(copy.blobHash, copy.size, root.toString());
  await f.consent.set(true);
  let now = 10000;
  const traffic = new IpfsReadBudget({now: () => now, wait: milliseconds => {now += milliseconds; return Promise.resolve();}});
  for (let n = 0; n < 32; n++) await traffic.take(2 * 1024 * 1024);
  const archive = new IndexedRecords<{id: string; bytes: Uint8Array}>({name: 'untouched-archive-' + crypto.randomUUID(), indexedDB});
  await archive.update(() => [{id: 'private', bytes: copy.bytes}, {id: 'downloaded', bytes: copy.bytes}]);
  const node = new BrowserIpfs({reservations: f.ledger, consent: f.consent, readBudget: () => Promise.resolve(),
    createNode: () => Promise.resolve({add: async input => (await fs.addBytes(input)).toString(), pin: (cid, signal) => pins.pin(cid, signal),
      unpin: cid => pins.unpin(cid), isPinned: cid => pins.isPinned(cid), collect: () => storage.gc(),
      read: (cid, signal) => fs.cat(CID.parse(cid), {signal}), routes: () => [...meshRoutes], dial: () => Promise.resolve(),
      close: async () => {await storage.stop(); await blocks.close(); await datastore.close();}})});
  await Effect.runPromise(node.resumeEffect());
  await assert.rejects(Effect.runPromise(node.forgetEffect(copy.blobHash)), /No block brokers/);
  assert.equal((await f.ledger.list()).length, 1);
  await Effect.runPromise(node.resetEffect());
  assert.deepEqual(await f.ledger.list(), []);
  assert.equal(await f.consent.get(), false);
  assert.deepEqual((await archive.get('private'))?.bytes, copy.bytes);
  assert.deepEqual((await archive.get('downloaded'))?.bytes, copy.bytes);
  await assert.rejects(traffic.take(1), /hourly bandwidth limit/);
  const freshBlocks = new ContributedBlocks('emberpage-mesh-blocks-v1');
  const freshMetadata = new IDBDatastore('emberpage-mesh-node-v1');
  await freshBlocks.open(); await freshMetadata.open();
  let remaining = 0;
  for await (const pair of freshBlocks.getAll()) {void pair; remaining++;}
  for await (const pair of freshMetadata.query({})) {void pair; remaining++;}
  assert.equal(remaining, 0);
  await freshBlocks.close(); await freshBlocks.destroy();
  await freshMetadata.close(); await freshMetadata.destroy();
});

await test('failed native startup closes partially opened stores so explicit reset cannot be blocked by its own handle', {timeout: 3000}, async () => {
  const blocks = new ContributedBlocks('emberpage-mesh-blocks-v1');
  await blocks.open(); await blocks.close();
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('emberpage-mesh-blocks-v1');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Fixture DB failed'));
  });
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction('emberpage-mesh-blocks-v1', 'readwrite');
    tx.objectStore('emberpage-mesh-blocks-v1').put(new Uint8Array([7]), 'invalid-cid-key');
    tx.oncomplete = () => resolve();
    tx.onabort = tx.onerror = () => reject(tx.error ?? new Error('Fixture write failed'));
  });
  db.close();
  const f = fixture();
  await f.consent.set(true);
  const node = new BrowserIpfs({reservations: f.ledger, consent: f.consent, readBudget: () => Promise.resolve()});
  await assert.rejects(Effect.runPromise(node.resumeEffect()));
  await Effect.runPromise(node.resetEffect());
  assert.equal(await f.consent.get(), false);
});

await test('failed pause persistence still closes this session and reports that a restart may resume contribution', async () => {
  const f = fixture();
  let failPause = false;
  const node = new BrowserIpfs({reservations: f.ledger, readBudget: () => Promise.resolve(), createNode: f.factory,
    consent: {get: f.consent.get, set: value => failPause && !value ? Promise.reject(new Error('Consent storage failed')) : f.consent.set(value)}});
  await Effect.runPromise(node.mirrorEffect(copy));
  failPause = true;
  await assert.rejects(Effect.runPromise(node.pauseEffect()), /stopped for this session.*may resume after restart/);
  assert.equal(f.trace.at(-1), 'close');
  assert.equal((await f.ledger.list()).length, 1);
  assert.equal(await f.consent.get(), true, 'The error must not falsely promise a persisted pause');
  failPause = false;
  await Effect.runPromise(node.pauseEffect());
  assert.equal(await f.consent.get(), false);
});

await test('reset closes the publisher even when consent persistence fails and never destroys stores before a durable pause', async () => {
  const f = fixture();
  let failPause = false, resets = 0;
  const node = new BrowserIpfs({reservations: f.ledger, readBudget: () => Promise.resolve(), createNode: f.factory,
    resetStorage: () => {resets++; return Promise.resolve();},
    consent: {get: f.consent.get, set: value => failPause && !value ? Promise.reject(new Error('Consent storage failed')) : f.consent.set(value)}});
  await Effect.runPromise(node.mirrorEffect(copy));
  failPause = true;
  await assert.rejects(Effect.runPromise(node.resetEffect()), /stopped for this session.*may resume after restart/);
  assert.equal(f.trace.at(-1), 'close');
  assert.equal(resets, 0);
  assert.equal((await f.ledger.list()).length, 1);
  assert.equal(await f.consent.get(), true);
  failPause = false;
  await Effect.runPromise(node.resetEffect());
  assert.equal(resets, 1);
  assert.deepEqual(await f.ledger.list(), []);
  assert.equal(await f.consent.get(), false);
});

await test('file serving OFF survives release, restart and reset without consuming payload quota', async () => {
  const name = crypto.randomUUID();
  const ledger = new IpfsReservations({name, indexedDB});
  await ledger.reserve(copy.blobHash, copy.size, cid);
  await ledger.setDisabled(copy.blobHash, true);
  assert.equal(await ledger.quarantined(), true);
  await assert.rejects(ledger.reserve(copy.blobHash, copy.size, cid), /off for this file/);
  await ledger.release(copy.blobHash);
  const reopened = new IpfsReservations({name, indexedDB});
  assert.deepEqual(await reopened.list(), []);
  assert.equal(await reopened.disabled(copy.blobHash), true);
  assert.equal(await reopened.quarantined(), false);
  await reopened.setDisabled(copy.blobHash, false);
  await reopened.reserve(copy.blobHash, copy.size, cid);
});
await test('failed file stop quarantines online resume and other shares until offline cleanup succeeds', async () => {
  const f = fixture();
  let fail = true;
  const node = new BrowserIpfs({reservations: f.ledger, consent: f.consent, readBudget: () => Promise.resolve(),
    createNode: async (contributing, offline, limit) => {
      const native = await f.factory(contributing, offline, limit);
      return {...native, unpin: async (value: string) => {
        if (fail) throw new Error('Damaged pin');
        await native.unpin(value);
      }};
    }});
  await Effect.runPromise(node.mirrorEffect(copy));
  await assert.rejects(Effect.runPromise(node.disableEffect(copy.blobHash)), /Damaged pin/);
  assert.equal(f.trace.at(-1), 'close');
  assert.equal(await f.ledger.quarantined(), true);
  const reopened = new BrowserIpfs({reservations: f.ledger, consent: f.consent, readBudget: () => Promise.resolve(), createNode: f.factory});
  await f.consent.set(true);
  await assert.rejects(Effect.runPromise(reopened.resumeEffect()), /needs cleanup/);
  await assert.rejects(Effect.runPromise(reopened.mirrorEffect(copy)), /off for this file/);
  const other = await encodeArticle({...copy.article, capturedAt: copy.article.capturedAt + 1});
  await assert.rejects(Effect.runPromise(reopened.mirrorEffect(other)), /needs cleanup/);
  assert.equal((await f.ledger.list()).length, 1);
  fail = false;
  await Effect.runPromise(node.disableEffect(copy.blobHash));
  assert.equal(f.trace.includes('maintenance'), true);
  assert.equal(await f.ledger.disabled(copy.blobHash), true);
  assert.deepEqual(await f.ledger.list(), []);
  await Effect.runPromise(node.resetEffect());
  assert.equal(await f.ledger.disabled(copy.blobHash), true);
});

await test('a delayed contribution policy read cannot recreate a publisher after Pause or Reset', async () => {
  for (const action of ['pause', 'reset'] as const) {
    const f = fixture();
    await f.consent.set(true);
    const gate = Promise.withResolvers<boolean>();
    const started = Promise.withResolvers<void>();
    const reservations = {
      reserve: f.ledger.reserve.bind(f.ledger), release: f.ledger.release.bind(f.ledger),
      list: f.ledger.list.bind(f.ledger), setDisabled: f.ledger.setDisabled.bind(f.ledger),
      quarantined: () => {started.resolve(); return gate.promise;}
    };
    const node = new BrowserIpfs({reservations, consent: f.consent, createNode: f.factory,
      readBudget: () => Promise.resolve(), resetStorage: () => Promise.resolve()});
    const resumed = Effect.runPromise(node.resumeEffect());
    await started.promise;
    await Effect.runPromise(action === 'pause' ? node.pauseEffect() : node.resetEffect());
    gate.resolve(false);
    await assert.rejects(resumed, /Contribution stopped/);
    assert.deepEqual(f.trace, []);
    assert.equal(await f.consent.get(), false);
  }
});
await test('OFF preferences are bounded without evicting intent or preventing an active file from stopping', async () => {
  const name = crypto.randomUUID();
  const rows = new IndexedRecords<{blobHash: string; size: number; disabled?: boolean}>({name, indexedDB, keyPath: 'blobHash'});
  await rows.update(() => [
    ...Array.from({length: 1000}, (_, i) => ({blobHash: i.toString(16).padStart(64, '0'), size: 0, disabled: true})),
    {blobHash: copy.blobHash, size: copy.size}
  ]);
  const ledger = new IpfsReservations({name, indexedDB});
  await ledger.setDisabled(copy.blobHash, true);
  await ledger.release(copy.blobHash);
  assert.equal(await ledger.disabled(copy.blobHash), true);
  assert.deepEqual(await ledger.list(), []);
  await assert.rejects(ledger.setDisabled('f'.repeat(64), true), /preference limit/);
  await assert.rejects(ledger.reserve('f'.repeat(64), 1), /limit is full/);
  assert.equal(await ledger.disabled('0'.repeat(64)), true);
});
await test('malformed contribution policies fail closed without resetting durable preferences', async () => {
  const name = crypto.randomUUID();
  const rows = new IndexedRecords<{blobHash: string; size: number; disabled: unknown}>({name, indexedDB, keyPath: 'blobHash'});
  await rows.update(() => [{blobHash: copy.blobHash, size: 0, disabled: 'yes'}]);
  const ledger = new IpfsReservations({name, indexedDB});
  await assert.rejects(ledger.quarantined());
  await assert.rejects(ledger.reserve(copy.blobHash, copy.size));
  assert.equal((await rows.update(records => records))[0]?.disabled, 'yes');
});
await test('file preference write failure still physically pauses the publisher and preserves payload accounting', async () => {
  const f = fixture();
  const reservations = {
    reserve: f.ledger.reserve.bind(f.ledger), release: f.ledger.release.bind(f.ledger),
    list: f.ledger.list.bind(f.ledger), quarantined: f.ledger.quarantined.bind(f.ledger),
    setDisabled: () => Promise.reject(new Error('Preference write failed'))
  };
  const node = new BrowserIpfs({reservations, consent: f.consent, createNode: f.factory, readBudget: () => Promise.resolve()});
  await Effect.runPromise(node.mirrorEffect(copy));
  await assert.rejects(Effect.runPromise(node.disableEffect(copy.blobHash)), /Preference write failed/);
  assert.equal(await f.consent.get(), false);
  assert.equal(f.trace.at(-1), 'close');
  assert.equal((await f.ledger.list()).length, 1);
});
await test('failed physical file stop keeps its publisher handle and OFF guard for an explicit retry', async () => {
  const f = fixture();
  let failing = true;
  const node = new BrowserIpfs({reservations: f.ledger, consent: f.consent, readBudget: () => Promise.resolve(),
    createNode: async (contributing, offline, limit) => {
      const native = await f.factory(contributing, offline, limit);
      return {...native,
        unpin: async (value: string) => {if (failing) throw new Error('Damaged pin'); await native.unpin(value);},
        close: async () => {if (failing) throw new Error('Physical stop failed'); await native.close();}
      };
    }});
  await Effect.runPromise(node.mirrorEffect(copy));
  await assert.rejects(Effect.runPromise(node.disableEffect(copy.blobHash)), /Physical stop failed/);
  assert.equal(await f.ledger.quarantined(), true);
  assert.equal(await f.ledger.disabled(copy.blobHash), true);
  failing = false;
  await Effect.runPromise(node.disableEffect(copy.blobHash));
  assert.equal(f.trace.filter(value => value === 'contributor').length, 1);
  assert.equal(f.trace.includes('maintenance'), false);
  assert.equal(f.trace.at(-1), 'close');
  assert.deepEqual(await f.ledger.list(), []);
});

await test('successful file stop preserves another retained file and the live publisher routes', async () => {
  const f = fixture();
  await Effect.runPromise(f.node.mirrorEffect(copy));
  const other = await encodeArticle({...copy.article, capturedAt: copy.article.capturedAt + 1});
  const otherCid = CID.createV1(0x55, await sha256.digest(other.bytes)).toString();
  await f.ledger.reserve(other.blobHash, other.size, otherCid);
  f.pins.add(otherCid);
  await Effect.runPromise(f.node.disableEffect(copy.blobHash));
  assert.equal(await f.consent.get(), true);
  assert.equal(f.trace.includes('close'), false);
  assert.equal(f.trace.includes('maintenance'), false);
  assert.equal(f.pins.has(otherCid), true);
  assert.deepEqual((await f.ledger.list()).map(record => record.blobHash), [other.blobHash]);
  assert.equal(await f.ledger.disabled(copy.blobHash), true);
});
