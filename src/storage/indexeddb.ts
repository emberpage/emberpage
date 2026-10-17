import { BoundaryError } from '../domain/errors.ts';
import { Effect, Schema } from 'effect';
import { isSnapshotRoutes } from '../domain/routes.ts';
import { SnapshotDag, snapshotDagBytes, validateSnapshotDag } from '../domain/dag.ts';
import { isSnapshotCid } from '../domain/cid.ts';
type ArticleCopy = import('../domain/types.ts').ArticleCopy;
type SavedCopySummary = import('../domain/types.ts').SavedCopySummary;
type StoredArticle = Omit<ArticleCopy, 'article'> & {
  id: string;
  url: string;
  title: string;
  capturedAt: number;
  listedAt: number;
  shared: boolean;
  pendingShare: boolean;
  storedAt: number;
  lastAccessedAt: number;
  expandedSize?: number;
  meshRetained?: boolean;
};
type ShareReceipt = import('../domain/types.ts').ShareReceipt;
import { decodeArticle } from '../domain/article.ts';
import { normalizeUrl } from '../domain/url.ts';
const MAX_RECORDS = 200,
  MAX_VAULT_BYTES: number = 32 * 1024 * 1024;
const encoder: TextEncoder = new TextEncoder(),
  HASH: RegExp = /^[a-f0-9]{64}$/;
export function recordBytes(record: unknown) {
  const { bytes, ...metadata } = record as {
    bytes?: unknown;
  };
  return (
    encoder.encode(JSON.stringify(metadata)).byteLength +
    (bytes instanceof Uint8Array ? bytes.byteLength : 0)
  );
}
export class IndexedRecords<T> {
  name: string;
  indexedDB: IDBFactory;
  keyPath: keyof T & string;
  dbPromise: Promise<IDBDatabase> | null;
  readonly initialize: ((db: IDBDatabase) => void) | undefined;
  constructor({
    name,
    indexedDB = globalThis.indexedDB,
    keyPath = 'id' as keyof T & string,
    initialize
  }: {
    name: string;
    indexedDB?: IDBFactory | undefined;
    keyPath?: (keyof T & string) | undefined;
    initialize?: (db: IDBDatabase) => void;
  }) {
    this.name = name;
    this.indexedDB = indexedDB;
    this.keyPath = keyPath;
    this.initialize = initialize;
    this.dbPromise = null;
  }
  open() {
    return (this.dbPromise ??= Effect.runPromise(
      Effect.tryPromise({
        try: () =>
          new Promise<IDBDatabase>(
            (
              resolve: (value: IDBDatabase | PromiseLike<IDBDatabase>) => void,
              reject: (reason?: unknown) => void
            ) => {
              const request: IDBOpenDBRequest = this.indexedDB.open(
                this.name,
                1
              );
              request.onupgradeneeded = () => {
                request.result.createObjectStore('records', {keyPath: this.keyPath});
                this.initialize?.(request.result);
              };
              request.onsuccess = () => resolve(request.result);
              request.onerror = request.onblocked = () => {
                this.dbPromise = null;
                reject(
                  request.error ||
                    new Error(
                      'Close other Ember Page windows to open the archive.'
                    )
                );
              };
            }
          ),
        catch: (cause) =>
          BoundaryError.from(cause, cause instanceof Error ? cause.message : 'Local storage failed.')
      })
    ));
  }
  async get(key: IDBValidKey): Promise<T | null> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('records', 'readonly');
      const request: IDBRequest<unknown> = tx.objectStore('records').get(key);
      let result: T | null = null;
      request.onsuccess = () => {result = request.result === undefined ? null : request.result as T;};
      tx.oncomplete = () => resolve(result);
      tx.onerror = tx.onabort = () => reject(tx.error || new Error('Local storage failed.'));
    });
  }
  async update(
    change: ((records: T[]) => T[]) | undefined = (records: T[]) => records
  ) {
    const db: IDBDatabase = await this.open();
    return new Promise(
      (
        resolve: (value: T[] | PromiseLike<T[]>) => void,
        reject: (reason?: unknown) => void
      ) => {
        const tx: IDBTransaction = db.transaction('records', 'readwrite'),
          store: IDBObjectStore = tx.objectStore('records');
        let result: T[] = [];
        let failure: unknown;
        tx.oncomplete = () => resolve(result);
        tx.onerror = tx.onabort = () =>
          reject(
            failure instanceof Error
              ? failure
              : tx.error || new Error('Local storage failed.')
          );
        const request: IDBRequest<unknown[]> = store.getAll();
        request.onsuccess = () => {
          try {
            const records: T[] = request.result as T[];
            result = change(records);
            const old: Map<T[keyof T & string], T> = new Map(
                records.map((record: T) => [record[this.keyPath], record])
              ),
              kept: Set<T[keyof T & string]> = new Set(
                result.map((record: T) => record[this.keyPath])
              );
            for (const key of old.keys())
              if (!kept.has(key)) store.delete(key as IDBValidKey);
            for (const record of result)
              if (old.get(record[this.keyPath]) !== record) store.put(record);
          } catch (error: unknown) {
            failure = error;
            tx.abort();
          }
        };
      }
    );
  }
  clear() {
    return this.update(() => []);
  }
}
const LegacyArticle = Schema.Struct({
  bytes: Schema.Uint8Array, contentHash: Schema.String, blobHash: Schema.String, urlHash: Schema.String,
  size: Schema.Number, url: Schema.String, title: Schema.String, capturedAt: Schema.Number, listedAt: Schema.Number,
  shared: Schema.Boolean, pendingShare: Schema.Boolean, storedAt: Schema.Number, lastAccessedAt: Schema.Number,
  expandedSize: Schema.optionalKey(Schema.Int.check(Schema.isBetween({minimum: 0, maximum: MAX_VAULT_BYTES}))),
  meshRetained: Schema.optionalKey(Schema.Boolean),
  knownCid: Schema.optionalKey(Schema.String.check(Schema.makeFilter(isSnapshotCid))),
});
function archiveBytes({id: _id, dag, ...record}: StoredArticle) {
  return recordBytes(record) + (dag ? Schema.is(SnapshotDag)(dag) ? snapshotDagBytes(dag) : recordBytes({dag}) : 0);
}
function lru(a: StoredArticle, b: StoredArticle) {
  return (
    b.lastAccessedAt - a.lastAccessedAt ||
    b.storedAt - a.storedAt ||
    a.contentHash.localeCompare(b.contentHash)
  );
}
export class LocalVault {
  store: IndexedRecords<StoredArticle>;
  now: () => number;
  maxRecords: number;
  maxBytes: number;
  readonly #retainedFiles: () => Promise<readonly string[]>;
  #ready: Promise<void> | undefined;
  constructor({
    name = 'emberpage-articles-v1',
    indexedDB = globalThis.indexedDB,
    now = () => Date.now(),
    maxRecords = MAX_RECORDS,
    maxBytes = MAX_VAULT_BYTES,
    retainedFiles = () => Promise.resolve([])
  }: {
    name?: string | undefined;
    indexedDB?: IDBFactory | undefined;
    now?: (() => number) | undefined;
    maxRecords?: number | undefined;
    maxBytes?: number | undefined;
    retainedFiles?: () => Promise<readonly string[]>;
  } = {}) {
    if (
      !Number.isSafeInteger(maxRecords) ||
      maxRecords < 1 ||
      !Number.isSafeInteger(maxBytes) ||
      maxBytes < 1
    )
      throw new Error('Invalid archive limits.');
    this.store = new IndexedRecords({
      name,
      indexedDB,
      keyPath: 'id',
      initialize: db => {db.createObjectStore('migration');}
    });
    this.now = now;
    this.maxRecords = maxRecords;
    this.maxBytes = maxBytes;
    this.#retainedFiles = retainedFiles;
  }
  async selectedContribution(enabled?: boolean): Promise<boolean> {
    if (enabled !== undefined) Schema.decodeUnknownSync(Schema.Boolean)(enabled);
    const db = await this.store.open();
    return new Promise<boolean>((resolve, reject) => {
      const tx = db.transaction('migration', enabled === undefined ? 'readonly' : 'readwrite', {durability: 'strict'});
      const store = tx.objectStore('migration');
      let value = enabled ?? false;
      const request = enabled === undefined ? store.get('selected-public-contribution') : store.put(enabled, 'selected-public-contribution');
      request.onsuccess = () => {
        if (enabled !== undefined || request.result === undefined) return;
        try {value = Schema.decodeUnknownSync(Schema.Boolean)(request.result);} catch {tx.abort();}
      };
      tx.oncomplete = () => resolve(value);
      tx.onabort = tx.onerror = () => reject(tx.error ?? new Error('The contribution preference could not be saved or read.'));
    });
  }
  async #prepare() {
    if (this.store.name !== 'emberpage-articles-v1') return;
    await (this.#ready ??= this.#migrate().catch(error => {this.#ready = undefined; throw error;}));
  }
  async #migrate() {
    const db = await this.store.open();
    const completed = await new Promise<unknown>((resolve, reject) => {
      const tx = db.transaction('migration', 'readonly'), request = tx.objectStore('migration').get('legacy-v1');
      let done: unknown;
      request.onsuccess = () => {done = request.result as unknown;};
      tx.oncomplete = () => resolve(done);
      tx.onabort = tx.onerror = () => reject(tx.error || new Error('Archive migration could not be read.'));
    });
    if (completed === 'complete') return;
    if (completed !== undefined && completed !== 'copied') throw new Error('Unknown archive migration state.');
    const names = new Set((await this.store.indexedDB.databases()).map(database => database.name));
    const incoming: StoredArticle[] = [];
    for (const name of ['emberpage-writer-v1', 'emberpage-reader-v1']) {
      if (!names.has(name) || completed === 'copied') continue;
      const rows = await new Promise<unknown[]>((resolve, reject) => {
        const open = this.store.indexedDB.open(name);
        open.onupgradeneeded = () => open.transaction?.abort();
        open.onerror = () => reject(open.error || new Error('The old archive could not be opened.'));
        open.onsuccess = () => {
          const source = open.result;
          try {
            const tx = source.transaction('records', 'readonly'), get = tx.objectStore('records').getAll();
            let rows: unknown[] = [];
            get.onsuccess = () => {rows = get.result as unknown[];};
            tx.oncomplete = () => {source.close(); resolve(rows);};
            tx.onerror = tx.onabort = () => {source.close(); reject(tx.error || new Error('The old archive could not be read.'));};
          } catch (error) {source.close(); reject(BoundaryError.from(error));}
        };
      });
      for (const row of rows) {
        if (!Schema.is(LegacyArticle)(row)) throw new Error('An old archive record has invalid metadata. The old archive was kept.');
        incoming.push({...row, id: `legacy:${name}:${row.contentHash}`});
      }
    }
    if (incoming.length > MAX_RECORDS || incoming.reduce((size, row) => size + archiveBytes(row), 0) > MAX_VAULT_BYTES ||
        incoming.reduce((size, row) => size + (row.expandedSize ?? row.bytes.length), 0) > MAX_VAULT_BYTES)
      throw new Error('The old archive exceeds the combined storage limit. Its files were kept.');
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(['records', 'migration'], 'readwrite', {durability: 'strict'}), records = tx.objectStore('records'), marker = tx.objectStore('migration');
      let failure: unknown;
      tx.oncomplete = () => resolve();
      tx.onerror = tx.onabort = () => reject(failure instanceof Error ? failure : tx.error || new Error('Archive migration failed. The old archive was kept.'));
      const check = marker.get('legacy-v1');
      check.onsuccess = () => {
        if (check.result === 'copied' || check.result === 'complete') return;
        const read = records.getAll();
        read.onsuccess = () => {
          try {
            const merged = new Map<string, StoredArticle>((read.result as StoredArticle[]).map(row => [row.id, row]));
            for (const row of incoming) {
              const id = HASH.test(row.blobHash) ? row.blobHash : row.id;
              const previous = merged.get(id);
              if (!previous) {merged.set(id, {...row, id}); continue;}
              const same = previous.contentHash === row.contentHash && previous.urlHash === row.urlHash && previous.size === row.size &&
                previous.url === row.url && previous.title === row.title && previous.capturedAt === row.capturedAt &&
                previous.bytes.length === row.bytes.length && previous.bytes.every((byte, index) => byte === row.bytes[index]);
              if (!same) {merged.set(row.id, row); continue;}
              const publicTimes = [previous, row].filter(copy => copy.shared).map(copy => copy.listedAt);
              merged.set(previous.id, {...previous, shared: previous.shared || row.shared, pendingShare: previous.pendingShare || row.pendingShare,
                meshRetained: previous.meshRetained || row.meshRetained, storedAt: Math.min(previous.storedAt, row.storedAt),
                lastAccessedAt: Math.max(previous.lastAccessedAt, row.lastAccessedAt),
                listedAt: publicTimes.length ? Math.min(...publicTimes) : previous.listedAt});
            }
            for (const row of merged.values()) records.put(row);
            marker.put('copied', 'legacy-v1');
          } catch (error) {failure = error; tx.abort();}
        };
      };
    });
    for (const name of ['emberpage-writer-v1', 'emberpage-reader-v1']) {
      if (!names.has(name)) continue;
      await new Promise<void>((resolve, reject) => {
        const open = this.store.indexedDB.open(name);
        open.onupgradeneeded = () => open.transaction?.abort();
        open.onerror = () => reject(open.error || new Error('The old archive could not be retired. Retry opening Ember Page.'));
        open.onsuccess = () => {
          const source = open.result;
          try {
            const tx = source.transaction('records', 'readwrite', {durability: 'strict'});
            let failure: unknown;
            tx.oncomplete = () => {source.close(); resolve();};
            tx.onerror = tx.onabort = () => {source.close(); reject(failure instanceof Error ? failure : tx.error || new Error('The old archive could not be retired. Retry opening Ember Page.'));};
            try {tx.objectStore('records').clear();} catch (error) {failure = error; tx.abort();}
          } catch (error) {source.close(); reject(BoundaryError.from(error));}
        };
      });
    }
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('migration', 'readwrite', {durability: 'strict'});
      tx.objectStore('migration').put('complete', 'legacy-v1');
      tx.oncomplete = () => resolve();
      tx.onerror = tx.onabort = () => reject(tx.error || new Error('Archive retirement did not finish. Retry opening Ember Page.'));
    });
  }
  async #update(change: (records: StoredArticle[]) => StoredArticle[]) {
    await this.#prepare();
    const retained = new Set(await this.#retainedFiles());
    return this.store.update(records => change(records.map(record =>
      retained.has(record.blobHash) ? {...record, meshRetained: true} : record)));
  }
  bounded(records: StoredArticle[]) {
    const ordered: StoredArticle[] = [...records].sort(
        (a: StoredArticle, b: StoredArticle) =>
          Number(Boolean(b.pendingShare || b.meshRetained)) - Number(Boolean(a.pendingShare || a.meshRetained)) || lru(a, b)
      ),
      kept: StoredArticle[] = [];
    let bytes = 0, expanded = 0;
    for (const record of ordered) {
      const size: number = archiveBytes(record);
      if (kept.length >= this.maxRecords || bytes + size > this.maxBytes || expanded + (record.expandedSize ?? record.bytes.length) > MAX_VAULT_BYTES) {
        if (record.pendingShare || record.meshRetained)
          throw new Error(
            'The archive is full of contributed copies or unfinished shares. Remove a copy in Manage to free space.'
          );
        continue;
      }
      bytes += size;
      expanded += record.expandedSize ?? record.bytes.length;
      kept.push(record);
    }
    return kept.sort(lru);
  }
  async saveRecord(
    copy: ArticleCopy,
    {
      shared = false,
      pendingShare = false
    }:
      | {
          shared?: boolean | undefined;
          pendingShare?: boolean | undefined;
        }
      | undefined = {}
  ) {
    if (copy.knownCid !== undefined && !isSnapshotCid(copy.knownCid)) throw new Error('Invalid saved IPFS address.');
    const dag = copy.dag ? await validateSnapshotDag(copy.knownCid ?? '', copy.dag, copy.bytes) : undefined;
    const decoded: ArticleCopy = await decodeArticle(copy.bytes, {
      expected: copy,
      now: this.now()
    });
    let saved: StoredArticle | undefined;
    await this.#update((records: StoredArticle[]) => {
      const previous: StoredArticle | undefined = records.find(
        (record: StoredArticle) => record.id === copy.blobHash
      );
      if (previous && (previous.bytes.length !== copy.bytes.length || !previous.bytes.every((byte, index) => byte === copy.bytes[index])))
        throw new Error('A different saved file claims this address. Remove its damaged copy before saving again.');
      if ((previous?.pendingShare || previous?.meshRetained) && previous.blobHash !== copy.blobHash)
        throw new Error(
          'Remove the contributed copy or finish the pending share before replacing this file.'
        );
      const previousCid = previous?.knownCid && isSnapshotCid(previous.knownCid) ? previous.knownCid : undefined;
      const knownCid = previousCid ?? copy.knownCid;
      const retainedDag = knownCid === copy.knownCid && dag ? dag : previousCid !== undefined && previousCid === knownCid ? previous?.dag : undefined;
      saved = {
        id: copy.blobHash,
        ...(knownCid ? {knownCid} : {}),
        ...(retainedDag ? {dag: retainedDag} : {}),
        expandedSize: encoder.encode(JSON.stringify(decoded.article)).byteLength + (retainedDag ? snapshotDagBytes(retainedDag) : 0),
        bytes: decoded.bytes,
        urlHash: decoded.urlHash,
        contentHash: decoded.contentHash,
        blobHash: decoded.blobHash,
        size: decoded.size,
        url: decoded.article.url,
        title: decoded.article.title,
        capturedAt: decoded.article.capturedAt,
        listedAt: copy.listedAt ?? decoded.article.capturedAt,
        shared: shared || previous?.shared === true,
        pendingShare: pendingShare || previous?.pendingShare === true,
        ...(previous?.meshRetained ? {meshRetained: true} : {}),
        storedAt: previous?.storedAt ?? this.now(),
        lastAccessedAt: Math.max(
          this.now(),
          ...records.map((record: StoredArticle) => record.lastAccessedAt + 1)
        )
      };
      if (archiveBytes(saved) > this.maxBytes)
        throw new Error('This article exceeds the local cache size limit.');
      const kept: StoredArticle[] = this.bounded([
        ...records.filter(
          (record: StoredArticle) => record.id !== copy.blobHash
        ),
        saved
      ]);
      if (!kept.includes(saved))
        throw new Error('The archive is full. Existing copies were kept.');
      return kept;
    });
    if (!saved) throw new Error('Local storage did not save this copy.');
    return { ...saved, article: decoded.article };
  }
  async getRecord(id: string) {
    await this.#prepare();
    const found = await this.store.get(id);
    if (!found) return null;
    const decoded = await decodeArticle(found.bytes, {expected: found, now: this.now()});
    const retained = await this.#update((records: StoredArticle[]) =>
      this.bounded(
        records.map((record: StoredArticle) => {
          if (record.id !== found.id) return record;
          if (record.blobHash !== found.blobHash)
            throw new Error('This saved copy changed. Open it again.');
          return {
            ...record,
            lastAccessedAt: Math.max(
              this.now(),
              ...records.map((item: StoredArticle) => item.lastAccessedAt + 1)
            )
          };
        })
      )
    );
    const saved = retained.find(record => record.id === found.id);
    if (!saved) return null;
    const {knownCid, dag, ...metadata} = saved;
    return {...metadata, ...(knownCid && isSnapshotCid(knownCid) ? {knownCid, ...(Schema.is(SnapshotDag)(dag) ? {dag} : {})} : {}), article: decoded.article};
  }
  async #records(rawUrl?: string) {
    const url = rawUrl === undefined ? undefined : normalizeUrl(rawUrl);
    const records: StoredArticle[] = await this.#update(
      (records: StoredArticle[]) => this.bounded(records)
    );
    return records.filter(record => url === undefined || record.url === url);
  }
  async listSummaries(rawUrl?: string): Promise<SavedCopySummary[]> {
    return (await this.#records(rawUrl)).map(({id, contentHash, blobHash, url, title, capturedAt, shared, pendingShare, meshRetained}) =>
      ({id, contentHash, blobHash, url, title, capturedAt, shared, pendingShare, ...(meshRetained ? {meshRetained} : {})}));
  }
  async listRecords(rawUrl?: string) {
    const result: (StoredArticle & {article: ArticleCopy['article']})[] = [];
    for (const record of await this.#records(rawUrl)) {
      try {
        const decoded = await decodeArticle(record.bytes, {expected: record, now: this.now()});
        const {knownCid, dag, ...metadata} = record;
        result.push({...metadata, ...(knownCid && isSnapshotCid(knownCid) ? {knownCid, ...(Schema.is(SnapshotDag)(dag) ? {dag} : {})} : {}), article: decoded.article});
      } catch { /* Damaged files stay in Manage; one rejected body cannot hide other readable copies. */ }
    }
    return result;
  }

  async flag(
    contentHash: string,
    field: 'shared' | 'pendingShare' | 'meshRetained',
    value: boolean,
    listedAt?: number, knownCid?: string
  ) {
    let changed: StoredArticle | null = null;
    await this.#update((records: StoredArticle[]) => {
      const updated: StoredArticle[] = records.map((record: StoredArticle) => {
        if (record.id !== contentHash) return record;
        if (knownCid && record.knownCid && record.knownCid !== knownCid) throw new Error('The snapshot CID does not match this saved file.');
        changed = {
          ...record,
          [field]: value === true,
          ...(listedAt === undefined ? {} : { listedAt }),
          ...(knownCid === undefined ? {} : {knownCid})
        };
        return changed;
      });
      const kept: StoredArticle[] = this.bounded(updated);
      if (changed && !kept.includes(changed))
        throw new Error('The archive is full. Existing copies were kept.');
      return kept;
    });
    return changed;
  }
  setShared(hash: string, value: boolean, listedAt?: number, knownCid?: string) {
    if (knownCid !== undefined && !isSnapshotCid(knownCid)) throw new Error('Invalid saved IPFS address.');
    if (
      listedAt !== undefined &&
      (!Number.isSafeInteger(listedAt) ||
        listedAt < 0 ||
        listedAt > this.now() + 60000)
    )
      throw new Error('Invalid listing timestamp.');
    return this.flag(hash, 'shared', value, listedAt, knownCid);
  }
  retainForMesh(hash: string) {
    return this.flag(hash, 'meshRetained', true);
  }
  async releaseFromMesh(blobHash: string) {
    await this.#prepare();
    await this.store.update(records => records.map(record => record.blobHash === blobHash ? {...record, meshRetained: false} : record));
  }
  setPending(hash: string, value: boolean) {
    return this.flag(hash, 'pendingShare', value);
  }
  async resetContributions() {
    await this.#prepare();
    // Recovery changes metadata only: do not decode bodies or apply LRU eviction.
    return this.store.update(records => records.map(record => ({...record, pendingShare: false, meshRetained: false})));
  }
  deleteRecord(id: string) {
    return this.#update(records => records.filter(record => record.id !== id));
  }
  async clear() {
    await this.#prepare();
    return this.store.clear();
  }
}
export class ShareReceipts {
  store: IndexedRecords<ShareReceipt>;
  maxRecords: number;
  maxBytes: number;
  constructor({
    name = 'emberpage-ipfs-shares-v2',
    indexedDB = globalThis.indexedDB,
    maxRecords = 20,
    maxBytes = 256 * 1024
  }: {
    name?: string | undefined;
    indexedDB?: IDBFactory | undefined;
    maxRecords?: number | undefined;
    maxBytes?: number | undefined;
  } = {}) {
    this.store = new IndexedRecords({
      name,
      indexedDB,
      keyPath: 'contentHash'
    });
    this.maxRecords = maxRecords;
    this.maxBytes = maxBytes;
  }
  async put(
    receipt: Omit<ShareReceipt, 'pinned'> & Partial<Pick<ShareReceipt, 'pinned'>>
  ) {
    if (
      !receipt ||
      !HASH.test(receipt.contentHash) ||
      !HASH.test(receipt.blobHash) ||
      !Number.isSafeInteger(receipt.size) ||
      receipt.size < 1 ||
      receipt.size > 2 * 1024 * 1024 ||
      (receipt.cid !== undefined && !isSnapshotCid(receipt.cid)) ||
      (receipt.routes !== undefined && !isSnapshotRoutes(receipt.routes)) ||
      (receipt.pinned === true && (receipt.cid === undefined || receipt.routes === undefined)) ||
      (receipt.copyId !== undefined && (typeof receipt.copyId !== 'string' || receipt.copyId.length > 512)) ||
      (receipt.pinned !== undefined && typeof receipt.pinned !== 'boolean')
    )
      throw new Error('Invalid share receipt.');
    const saved: ShareReceipt = {
      contentHash: receipt.contentHash,
      ...(receipt.copyId === undefined ? {} : {copyId: receipt.copyId}),
      blobHash: receipt.blobHash,
      size: receipt.size,
      ...(receipt.cid === undefined ? {} : { cid: receipt.cid }),
      ...(receipt.routes === undefined ? {} : { routes: [...receipt.routes] }),
      pinned: receipt.pinned ?? false
    };
    await this.store.update((records: ShareReceipt[]) => {
      const next: ShareReceipt[] = [
        ...records.filter(
          (record: ShareReceipt) => record.contentHash !== saved.contentHash
        ),
        saved
      ];
      if (
        next.length > this.maxRecords ||
        next.reduce(
          (size: number, record: ShareReceipt) => size + recordBytes(record),
          0
        ) > this.maxBytes
      )
        throw new Error(
          'Pending shares are full. Finish or discard a pending share.'
        );
      return next;
    });
    return saved;
  }
  get(hash: string) {
    return this.store.get(hash);
  }
  list() {
    return this.store.update();
  }
  delete(hash: string) {
    return this.store.update((records: ShareReceipt[]) =>
      records.filter((record: ShareReceipt) => record.contentHash !== hash)
    );
  }
  clear() {
    return this.store.clear();
  }
}
