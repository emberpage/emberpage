import {Effect, Predicate} from 'effect';
import test from 'node:test';
import assert from 'node:assert/strict';
import {IDBFactory, IDBObjectStore} from 'fake-indexeddb';
import {CID} from 'multiformats/cid';
import {create as createDigest} from 'multiformats/hashes/digest';
import {encodeArticle} from '../src/domain/article.ts';
import {IndexedRecords, LocalVault, recordBytes} from '../src/storage/indexeddb.ts';

const now = Date.now();
async function stored(capturedAt = now - 10_000) {
  const {article, ...copy} = await Effect.runPromise(Effect.promise(() => encodeArticle({url: 'https://example.org/article', title: 'Exact snapshot', byline: 'Fixture',
    content: '<p>Saved article with exact independent file identity.</p>', capturedAt})));
  return {...copy, url: article.url, title: article.title, capturedAt, listedAt: capturedAt, shared: false,
    pendingShare: false, meshRetained: false, storedAt: capturedAt, lastAccessedAt: capturedAt};
}
async function seed(indexedDB: IDBFactory, name: string, rows: Awaited<ReturnType<typeof stored>>[]) {
  const store = new IndexedRecords<Awaited<ReturnType<typeof stored>>>({name, indexedDB, keyPath: 'contentHash'});
  await store.update(() => rows);
  return store;
}
await test('one archive upgrades both legacy stores without collapsing equal content with different files or resurrecting deleted copies', async () => {
  const indexedDB = new IDBFactory(), first = await stored(), later = await stored(now - 5_000);
  assert.equal(first.contentHash, later.contentHash);
  assert.notEqual(first.blobHash, later.blobHash);
  const writer = await seed(indexedDB, 'emberpage-writer-v1', [{...first, pendingShare: true, meshRetained: true}]);
  const reader = await seed(indexedDB, 'emberpage-reader-v1', [{...later, shared: true}]);
  const archive = new LocalVault({indexedDB});
  assert.deepEqual(new Set((await archive.listSummaries()).map(row => row.id)), new Set([first.blobHash, later.blobHash]));
  assert.deepEqual((await archive.getRecord(first.blobHash))?.bytes, first.bytes);
  assert.deepEqual((await archive.getRecord(later.blobHash))?.bytes, later.bytes);
  assert.equal((await archive.getRecord(first.blobHash))?.shared, false);
  assert.equal((await archive.getRecord(later.blobHash))?.pendingShare, false);
  await archive.deleteRecord(later.blobHash);
  assert.equal((await new LocalVault({indexedDB}).listSummaries()).length, 1);
  assert.equal((await writer.update()).length, 0);
  assert.equal((await reader.update()).length, 0);
});
await test('duplicate exact files merge only their own historical decisions and public listing time', async () => {
  const indexedDB = new IDBFactory(), copy = await stored();
  await seed(indexedDB, 'emberpage-writer-v1', [{...copy, pendingShare: true, lastAccessedAt: now}]);
  await seed(indexedDB, 'emberpage-reader-v1', [{...copy, shared: true, listedAt: now - 1000}]);
  const archive = new LocalVault({indexedDB});
  const record = await archive.getRecord(copy.blobHash);
  assert.equal((await archive.listSummaries()).length, 1);
  assert.equal(record?.shared, true);
  assert.equal(record?.pendingShare, true);
  assert.equal(record?.listedAt, now - 1000, 'A private capture time does not invent an earlier public listing');
  assert.deepEqual(record?.bytes, copy.bytes);
});
await test('damaged declared-hash collisions remain independently visible and removable without decoding during upgrade', async () => {
  const indexedDB = new IDBFactory(), copy = await stored();
  await seed(indexedDB, 'emberpage-writer-v1', [copy]);
  const damaged = {...copy, bytes: new Uint8Array([1, 2, 3]), meshRetained: true};
  await seed(indexedDB, 'emberpage-reader-v1', [damaged]);
  const archive = new LocalVault({indexedDB}), summaries = await archive.listSummaries();
  assert.equal(summaries.length, 2);
  const recovery = summaries.find(row => row.id !== copy.blobHash);
  assert.ok(recovery);
  await assert.rejects(archive.getRecord(recovery.id));
  assert.deepEqual((await archive.getRecord(copy.blobHash))?.bytes, copy.bytes);
  await archive.deleteRecord(recovery.id);
  assert.equal((await archive.listSummaries()).length, 1);
});
await test('migration records and completion marker commit together, then retry once without touching legacy bytes', async () => {
  const indexedDB = new IDBFactory(), copy = await stored();
  const source = await seed(indexedDB, 'emberpage-writer-v1', [copy]);
  const archive = new LocalVault({indexedDB}), descriptor = Object.getOwnPropertyDescriptor(IDBObjectStore.prototype, 'put');
  assert.ok(descriptor);
  const put: unknown = descriptor.value;
  assert.ok(Predicate.isFunction(put));
  Object.defineProperty(IDBObjectStore.prototype, 'put', {...descriptor, value(this: IDBObjectStore, value: unknown, key?: IDBValidKey): unknown {
    if (this.name === 'migration') {assert.equal(this.transaction.durability, 'strict'); throw new Error('Synthetic marker failure');}
    return Reflect.apply(put, this, [value, key]);
  }});
  try { await assert.rejects(archive.listSummaries(), /marker failure/); }
  finally {Object.defineProperty(IDBObjectStore.prototype, 'put', descriptor);}
  assert.equal((await archive.store.update()).length, 0, 'Aborted marker write also aborts all imported rows');
  assert.deepEqual((await source.update())[0]?.bytes, copy.bytes);
  assert.equal((await archive.listSummaries()).length, 1);
});
await test('ordinary exact-file saves retain both timestamp variants, and flags or deletion select only one local file', async () => {
  const archive = new LocalVault({name: crypto.randomUUID(), indexedDB: new IDBFactory()}), first = await stored(), later = await stored(now - 5000);
  const a = await archive.saveRecord({...first, article: {url: first.url, title: first.title, byline: 'Fixture', capturedAt: first.capturedAt, content: '<p>Saved article with exact independent file identity.</p>'}});
  const b = await archive.saveRecord({...later, article: a.article});
  assert.equal((await archive.listSummaries()).length, 2);
  await archive.setPending(a.id, true);
  assert.equal((await archive.getRecord(b.id))?.pendingShare, false);
  await archive.deleteRecord(b.id);
  assert.equal((await archive.getRecord(a.id))?.pendingShare, true);
});

await test('partial legacy retirement never reimports cleared rows and retries cleanup before archive access', async () => {
  const indexedDB = new IDBFactory(), first = await stored(), later = await stored(now - 5000);
  const writer = await seed(indexedDB, 'emberpage-writer-v1', [first]);
  const reader = await seed(indexedDB, 'emberpage-reader-v1', [later]);
  const archive = new LocalVault({indexedDB}), descriptor = Object.getOwnPropertyDescriptor(IDBObjectStore.prototype, 'clear');
  assert.ok(descriptor);
  const clear: unknown = descriptor.value;
  assert.ok(Predicate.isFunction(clear));
  Object.defineProperty(IDBObjectStore.prototype, 'clear', {...descriptor, value(this: IDBObjectStore): unknown {
    if (this.transaction.db.name === 'emberpage-reader-v1') {assert.equal(this.transaction.durability, 'strict'); throw new Error('Synthetic retirement failure');}
    return Reflect.apply(clear, this, []);
  }});
  try {await assert.rejects(archive.listSummaries(), /retirement failure/);}
  finally {Object.defineProperty(IDBObjectStore.prototype, 'clear', descriptor);}
  assert.equal((await writer.update()).length, 0);
  assert.equal((await reader.update()).length, 1);
  assert.equal((await archive.store.update()).length, 2, 'Primary exact files committed before either source retired');
  assert.equal((await new LocalVault({indexedDB}).listSummaries()).length, 2);
  assert.equal((await reader.update()).length, 0);
  await archive.clear();
  assert.equal((await new LocalVault({indexedDB}).listSummaries()).length, 0);
});

await test('a full combined legacy archive retains all 200 exact raw files and 32MiB logical/expanded accounting on its first list and reopen', async () => {
  const indexedDB = new IDBFactory(), copy = await stored(), limit = 16 * 1024 * 1024;
  for (const [side, name] of [['a', 'emberpage-writer-v1'], ['b', 'emberpage-reader-v1']] as const) {
    const rows = Array.from({length: 100}, (_, index) => ({...copy,
      contentHash: side + index.toString(16).padStart(63, '0'), blobHash: (side === 'a' ? 'c' : 'd') + index.toString(16).padStart(63, '0'),
      bytes: new Uint8Array(160_000), size: 160_000, expandedSize: Math.floor(limit / 100), pendingShare: index === 0,
    }));
    const last = rows.at(-1);
    assert.ok(last);
    last.expandedSize += limit - rows.reduce((total, row) => total + row.expandedSize, 0);
    const remaining = limit - rows.reduce((total, row) => total + recordBytes(row), 0);
    last.bytes = new Uint8Array(last.bytes.length + remaining);
    last.size = last.bytes.length;
    assert.equal(rows.reduce((total, row) => total + recordBytes(row), 0), limit);
    await seed(indexedDB, name, rows);
  }
  const archive = new LocalVault({indexedDB});
  assert.equal((await archive.listSummaries()).length, 200, 'Listing does not evict solely because both old capacities are now together');
  const rows = await archive.store.update();
  assert.equal(rows.reduce((total, {id: _id, ...row}) => total + recordBytes(row), 0), 2 * limit);
  assert.equal(rows.reduce((total, row) => total + (row.expandedSize ?? 0), 0), 2 * limit);
  assert.equal((await new LocalVault({indexedDB}).listSummaries()).length, 200);
  assert.ok(recordBytes({...copy, id: 'a'.repeat(64)}) > recordBytes(copy), 'Shared recordBytes still counts event IDs outside the private archive meter');
});

await test('a failed final migration marker leaves copied files intact and retries only retirement without resurrection', async () => {
  const indexedDB = new IDBFactory(), copy = await stored();
  const source = await seed(indexedDB, 'emberpage-writer-v1', [copy]);
  const archive = new LocalVault({indexedDB}), descriptor = Object.getOwnPropertyDescriptor(IDBObjectStore.prototype, 'put');
  assert.ok(descriptor);
  const put: unknown = descriptor.value;
  assert.ok(Predicate.isFunction(put));
  Object.defineProperty(IDBObjectStore.prototype, 'put', {...descriptor, value(this: IDBObjectStore, value: unknown, key?: IDBValidKey): unknown {
    if (this.name === 'migration' && value === 'complete') {
      assert.equal(this.transaction.durability, 'strict');
      throw new Error('Synthetic completion failure');
    }
    return Reflect.apply(put, this, [value, key]);
  }});
  try {await assert.rejects(archive.listSummaries(), /completion failure/);}
  finally {Object.defineProperty(IDBObjectStore.prototype, 'put', descriptor);}
  assert.equal((await source.update()).length, 0, 'Source was retired only after primary commit');
  assert.deepEqual((await archive.store.update())[0]?.bytes, copy.bytes);
  assert.equal((await archive.listSummaries()).length, 1);
  await archive.deleteRecord(copy.blobHash);
  assert.equal((await new LocalVault({indexedDB}).listSummaries()).length, 0);
});

await test('known CID is separate local metadata and malformed auxiliary CID never breaks intact offline bytes', async () => {
  const indexedDB = new IDBFactory(), vault = new LocalVault({indexedDB});
  const copy = await encodeArticle({url: 'https://example.org/known', title: 'Known CID', byline: '', capturedAt: Date.now(), content: '<p>Unchanged exact bytes.</p>'});
  const knownCid = CID.createV1(0x55, createDigest(0x12, Uint8Array.from(Buffer.from(copy.blobHash, 'hex')))).toString();
  await vault.saveRecord({...copy, knownCid});
  const reopened = new LocalVault({indexedDB});
  assert.equal((await reopened.getRecord(copy.blobHash))?.knownCid, knownCid);
  assert.deepEqual((await reopened.getRecord(copy.blobHash))?.bytes, copy.bytes);
  await vault.store.update(rows => rows.map(row => ({...row, knownCid: 'damaged'})));
  assert.equal((await reopened.getRecord(copy.blobHash))?.knownCid, undefined);
  assert.deepEqual((await reopened.getRecord(copy.blobHash))?.bytes, copy.bytes);
  assert.equal((await reopened.listRecords()).length, 1);
});
