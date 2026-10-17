import { Deferred, Effect, Exit, Schema, Semaphore } from 'effect';
import { createHeliaLight } from 'helia';
import { delegatedHTTPRouter } from '@helia/delegated-routing-client';
import { withLibp2pLight } from '@helia/libp2p';
import { withBitswap } from '@helia/bitswap';
import { fixedSize } from 'ipfs-unixfs-importer/chunker';
import { unixfs } from '@helia/unixfs';
import { circuitRelayTransport } from '@libp2p/circuit-relay-v2';
import { webRTC } from '@libp2p/webrtc';
import { webSockets } from '@libp2p/websockets';
import { bootstrap } from '@libp2p/bootstrap';
import { kadDHT } from '@libp2p/kad-dht';
import { identify, identifyPush } from '@libp2p/identify';
import { ping } from '@libp2p/ping';
import { noise } from '@libp2p/noise';
import { yamux } from '@libp2p/yamux';
import { multiaddr } from '@multiformats/multiaddr';
import { IDBBlockstore } from 'blockstore-idb';
import { BaseBlockstore, BlackHoleBlockstore } from 'blockstore-core';
import { IDBDatastore } from 'datastore-idb';
import { MemoryDatastore } from 'datastore-core';
import { Key, type Datastore } from 'interface-datastore';
import { CID } from 'multiformats/cid';
import { decodeArticle, MAX_ARTICLE_BYTES } from '../domain/article.ts';
import { BoundaryError, IpfsQuotaError } from '../domain/errors.ts';
import { validateSnapshotDag } from '../domain/dag.ts';
import { isSnapshotCid, MAX_IPFS_DAG_OVERHEAD } from '../domain/cid.ts';
import { isSnapshotRoute, PUBLIC_BOOTSTRAP_ROUTES, ReaderRoutes, isPublicPeerAddress } from '../domain/routes.ts';
import type { ArticleCopy, IpfsMirror, Listing, SnapshotBlock } from '../domain/types.ts';

const io = <A>(operation: (signal: AbortSignal) => PromiseLike<A>) =>
  Effect.tryPromise({try: operation, catch: cause => BoundaryError.from(cause)});
const reject = (message: string) => Effect.fail(BoundaryError.from(new Error(message)));
const pauseNotSaved = (cause: unknown) => BoundaryError.from(cause,
  'Contribution stopped for this session, but the pause could not be saved. It may resume after restart; retry pausing or resetting contributions.');
const BYTE_LIMIT = 32 * 1024 * 1024;

/** Aggregate native send pacing; encoded data-bearing frames, not socket overhead. */
export class IpfsUploadPacer {
  readonly #gate = Semaphore.makeUnsafe(1);
  readonly #now: () => number;
  readonly #wait: (milliseconds: number) => Effect.Effect<void, BoundaryError>;
  #availableAt = 0;
  #waiting = 0;
  constructor({now = () => performance.now(), wait = (milliseconds: number) => Effect.sleep(milliseconds)}: {
    now?: () => number; wait?: (milliseconds: number) => Effect.Effect<void, BoundaryError>
  } = {}) {this.#now = now; this.#wait = wait;}
  readonly sendEffect = Effect.fn('IpfsUploadPacer.send')(function*(this: IpfsUploadPacer, bytes: number, send: () => boolean, signal?: AbortSignal) {
    yield* Effect.try({try: () => signal?.throwIfAborted(), catch: cause => BoundaryError.from(cause)});
    yield* Schema.decodeUnknownEffect(Schema.Int.check(Schema.isBetween({minimum: 1, maximum: 512 * 1024})))(bytes)
      .pipe(Effect.mapError(cause => BoundaryError.from(cause)));
    return yield* Effect.acquireUseRelease(
      Effect.suspend(() => this.#waiting >= 2 ? reject('The mesh upload queue is full.') : Effect.sync(() => {this.#waiting++;})),
      () => this.#gate.withPermit(Effect.gen({self: this}, function* () {
        yield* this.#wait(Math.max(0, this.#availableAt - this.#now()));
        // Invoke the native synchronous send under the permit, without a promise gap.
        return yield* Effect.try({try: () => {
          signal?.throwIfAborted();
          const writable = send();
          this.#availableAt = this.#now() + bytes * 1000 / (256 * 1024);
          return writable;
        }, catch: cause => BoundaryError.from(cause)});
      })),
      () => Effect.sync(() => {this.#waiting--;}));
  });
}

/** A native pin walker can inspect local blocks, never fetch or announce them. */
class PinBlocks extends BaseBlockstore {
  readonly #blocks: ContributedBlocks;
  constructor(blocks: ContributedBlocks) {super(); this.#blocks = blocks;}
  override get(...args: Parameters<IDBBlockstore['get']>) {return this.#blocks.localRead(...args);}
  override has(...args: Parameters<IDBBlockstore['has']>) {return this.#blocks.has(...args);}
}

/** Only explicitly contributed blocks enter this store. */
export class ContributedBlocks extends IDBBlockstore {
  #stored = 0;
  readonly #mutations = new Map<string, Promise<void>>();
  readonly #readBudget: ((bytes: number, signal?: AbortSignal) => Promise<void>) | undefined;
  constructor(name: string, readBudget?: (bytes: number, signal?: AbortSignal) => Promise<void>) {
    super(name);
    this.#readBudget = readBudget;
  }
  override async open() {
    await super.open();
    this.#stored = 0;
    for await (const pair of super.getAll()) for await (const bytes of super.get(pair.cid)) this.#stored += bytes.length;
  }
  async #mutate<A>(cid: CID, operation: () => Promise<A>): Promise<A> {
    const key = cid.multihash.bytes.join(',');
    const previous = this.#mutations.get(key);
    const {promise, resolve} = Promise.withResolvers<void>();
    this.#mutations.set(key, promise);
    try {
      await previous;
      return await operation();
    } finally {
      resolve();
      if (this.#mutations.get(key) === promise) this.#mutations.delete(key);
    }
  }
  override async put(...args: Parameters<IDBBlockstore['put']>) {
    const [cid, input, options] = args;
    return this.#mutate(cid, async () => {
      options?.signal?.throwIfAborted();
      if (await super.has(cid, options)) return cid;
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const bytes of input instanceof Uint8Array ? [input] : input) {
        size += bytes.length;
        if (size > MAX_ARTICLE_BYTES || this.#stored + size > BYTE_LIMIT)
          throw new Error('The mesh block storage limit is full. Remove contributed copies in Manage.');
        chunks.push(bytes);
      }
      const bytes = new Uint8Array(size); let offset = 0;
      for (const chunk of chunks) {bytes.set(chunk, offset); offset += chunk.length;}
      options?.signal?.throwIfAborted();
      if (this.#stored + size > BYTE_LIMIT)
        throw new Error('The mesh block storage limit is full. Remove contributed copies in Manage.');
      this.#stored += size;
      try {
        await super.put(cid, bytes);
      } catch (error) {
        this.#stored -= size;
        throw error;
      }
      return cid;
    });
  }
  override async *get(...args: Parameters<IDBBlockstore['get']>) {
    for await (const bytes of super.get(...args)) {
      await this.#readBudget?.(bytes.length, args[1]?.signal);
      args[1]?.signal?.throwIfAborted();
      yield bytes;
    }
  }
  localRead(...args: Parameters<IDBBlockstore['get']>) {return super.get(...args);}
  localPins(datastore: Datastore) {
    // This storage-only Helia instance is never started and has no brokers or
    // network resources. It shares the original store/accounting, not a second DB.
    return createHeliaLight({datastore, blockstore: new PinBlocks(this), routers: [], blockBrokers: []}).pins;
  }
  override async delete(...args: Parameters<IDBBlockstore['delete']>) {
    const [cid, options] = args;
    return this.#mutate(cid, async () => {
      options?.signal?.throwIfAborted();
      let size = 0;
      if (await super.has(cid, options)) for await (const bytes of super.get(cid, options)) size += bytes.length;
      options?.signal?.throwIfAborted();
      // Join the native write before releasing the guard or changing accounting.
      await super.delete(cid);
      this.#stored -= size;
    });
  }
}

interface DownloadLimit {
  maximumBytes: number;
  budget?: {remainingBytes: number};
}
/** Capture bounded provenance without making received blocks available to peers. */
export class ReceivedBlocks extends BlackHoleBlockstore {
  readonly #blocks = new Map<string, SnapshotBlock>();
  snapshotBlocks() {return [...this.#blocks.values()];}
  #remaining: number;
  readonly #budget: DownloadLimit['budget'];
  constructor(limit: DownloadLimit) {super(); this.#remaining = limit.maximumBytes; this.#budget = limit.budget;}
  override async put(...args: Parameters<BlackHoleBlockstore['put']>) {
    const [cid, input, options] = args;
    const chunks: Uint8Array[] = []; let size = 0;
    for await (const bytes of input instanceof Uint8Array ? [input] : input) {
      options?.signal?.throwIfAborted();
      chunks.push(bytes); size += bytes.length;
      if (bytes.length > this.#remaining) throw new Error('The snapshot exceeds its block download limit.');
      if (this.#budget && bytes.length > this.#budget.remainingBytes) {
        this.#budget.remainingBytes = 0;
        throw new Error('The article search reached its download limit.');
      }
      this.#remaining -= bytes.length;
      if (this.#budget) this.#budget.remainingBytes -= bytes.length;
    }
    const bytes = new Uint8Array(size); let offset = 0;
    for (const chunk of chunks) {bytes.set(chunk, offset); offset += chunk.length;}
    this.#blocks.set(cid.toV1().toString(), {cid: cid.toString(), bytes});
    return cid;
  }
}

interface MeshNode {
  snapshotBlocks?(): SnapshotBlock[];
  restore?(blocks: readonly SnapshotBlock[], signal: AbortSignal): Promise<void>;
  add(bytes: Uint8Array, signal: AbortSignal): Promise<string>;
  pin(cid: string, signal: AbortSignal): Promise<void>;
  unpin(cid: string): Promise<void>;
  isPinned(cid: string): Promise<boolean>;
  collect(): Promise<void>;
  read(cid: string, signal: AbortSignal): AsyncIterable<Uint8Array>;
  routes(): string[];
  dial(route: string, signal: AbortSignal): Promise<void>;
  close(): Promise<void>;
}
/** Native root-pin semantics stay inside the mesh adapter. */
export class SnapshotPins {
  readonly #pins: ReturnType<typeof createHeliaLight>['pins'];
  constructor(pins: ReturnType<typeof createHeliaLight>['pins']) {this.#pins = pins;}
  async #complete(cid: CID): Promise<void> {
    try {await this.#pins.get(cid); return;} catch (error) {
      if (!(error instanceof Error) || error.name !== 'NotFoundError') throw error;
    }
    // Helia resumes existing block marks and writes the root record last.
    for await (const block of this.#pins.add(cid)) {void block;}
  }
  async pin(cid: string, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    // Once entered, local pin metadata finishes; the mesh joins it on cancellation.
    await this.#complete(CID.parse(cid));
  }
  async unpin(cid: string): Promise<void> {
    const root = CID.parse(cid);
    await this.#complete(root);
    for await (const block of this.#pins.rm(root)) {void block;}
  }
  isPinned(cid: string): Promise<boolean> {return this.#pins.isPinned(CID.parse(cid));}
}
interface Consent {
  get(): Promise<boolean>;
  set(enabled: boolean): Promise<void>;
}
interface Reservations {
  reserve(blobHash: string, size: number, cid?: string): Promise<boolean>;
  setDisabled(blobHash: string, disabled: boolean): Promise<void>;
  quarantined(): Promise<boolean>;
  release(blobHash: string): Promise<void>;
  list(): Promise<{blobHash: string; size: number; cid?: string}[]>;
}
const consentStore = (): Consent => {
  const datastore = new IDBDatastore('emberpage-mesh-consent-v1');
  const key = new Key('/serving');
  let opening: Promise<void> | undefined;
  const access = async <A>(operation: () => Promise<A>) => {
    await (opening ??= datastore.open());
    return operation();
  };
  return {
    get: () => access(async () => await datastore.has(key) && (await datastore.get(key))[0] === 1),
    set: enabled => access(async () => {await datastore.put(key, new Uint8Array([enabled ? 1 : 0]));})
  };
};
const resetBrowserStorage = async (): Promise<void> => {
  await new IDBBlockstore('emberpage-mesh-blocks-v1').destroy();
  await new IDBDatastore('emberpage-mesh-node-v1').destroy();
};
type UploadFrame = (bytes: number, send: () => boolean, signal: AbortSignal) => Promise<boolean>;
type ConnectionGater = NonNullable<Parameters<typeof withLibp2pLight>[1]['connectionGater']>;
type RawConnection = Parameters<NonNullable<ConnectionGater['denyInboundConnection']>>[0];

/** Atomically admit upgraded connections; native close releases their slots. */
export const createIpfsConnectionGater = (contributing: boolean): ConnectionGater => {
  const admitted = new Set<RawConnection>();
  const admit = (connection: RawConnection, limit: number) => {
    if (admitted.has(connection)) return false;
    if (connection.status !== 'open') return true;
    if (admitted.size >= limit) {
      return connection.close({signal: AbortSignal.timeout(1000)}).then(() => true, () => {
        connection.abort(new Error('Mesh connection capacity reached.'));
        return true;
      });
    }
    admitted.add(connection);
    connection.addEventListener('close', () => {admitted.delete(connection);}, {once: true});
    return false;
  };
  return {
    denyDialMultiaddr: address => !isPublicPeerAddress(address.toString()) || admitted.size >= (contributing ? 8 : 4),
    denyInboundUpgradedConnection: (_peer, connection) => admit(connection, contributing ? 12 : 4),
    denyOutboundUpgradedConnection: (_peer, connection) => admit(connection, contributing ? 8 : 4)
  };
};
const createBrowserNode = async (contributing: boolean, offline = false, download: DownloadLimit = {maximumBytes: MAX_ARTICLE_BYTES + MAX_IPFS_DAG_OVERHEAD}, readBudget: (bytes: number, signal?: AbortSignal) => Promise<void>, upload: UploadFrame): Promise<MeshNode> => {
  const uploadSession = new AbortController();
  const datastore = contributing ? new IDBDatastore('emberpage-mesh-node-v1') : new MemoryDatastore();
  const blocks = contributing ? new ContributedBlocks('emberpage-mesh-blocks-v1', offline ? undefined : readBudget) : new ReceivedBlocks(download);
  const closeStores = async () => {
    if (blocks instanceof IDBBlockstore) await blocks.close();
    if (datastore instanceof IDBDatastore) await datastore.close();
  };
  try {
    if (datastore instanceof IDBDatastore) await datastore.open();
    if (blocks instanceof IDBBlockstore) await blocks.open();
  } catch (error) {await closeStores(); throw error;}
  const storage = createHeliaLight({datastore, blockstore: blocks, routers: offline ? [] : [delegatedHTTPRouter({url: 'https://delegated-ipfs.dev', filterProtocols: ['transport-bitswap'], filterAddrs: ['webrtc','wss','tls']})]});
  const connected = offline ? undefined : withBitswap(withLibp2pLight(storage, {
    // Leave four slots for reader relay/WebRTC upgrades; at most two discovery dials run in parallel.
    connectionGater: createIpfsConnectionGater(contributing),
    addresses: {listen: contributing ? ['/p2p-circuit', '/webrtc'] : []},
    connectionManager: {maxConnections: contributing ? 12 : 4, maxParallelDials: 2, maxDialQueueLength: 12},
    transports: [webSockets(), circuitRelayTransport({maxReservationQueueLength: 12, maxInboundStopStreams: 4, maxOutboundStopStreams: 4}), webRTC()],
    connectionEncrypters: [noise()], streamMuxers: [yamux()],
    peerDiscovery: contributing ? [bootstrap({list: [...PUBLIC_BOOTSTRAP_ROUTES]})] : [],
    services: {ping: ping(), identify: identify(), identifyPush: identifyPush(), ...(contributing ? {dht: kadDHT({clientMode: true})} : {})}
  }), {...(contributing ? {sendFrame: (bytes: number, send: () => boolean, options: {signal?: AbortSignal}) => upload(bytes, send,
      options.signal ? AbortSignal.any([options.signal, uploadSession.signal]) : uploadSession.signal)} : {}),
    maxInboundStreams: 4, maxOutboundStreams: 4, maxWantlistSize: 64,
    maxIncomingMessageSize: 512 * 1024, maxOutgoingMessageSize: 512 * 1024,
    sendBlocksMaxQueueLength: 4, messageSendConcurrency: 2});
  const node = connected ?? storage;
  const fs = unixfs(node);
  const pins = new SnapshotPins(blocks instanceof ContributedBlocks ? blocks.localPins(datastore) : node.pins);
  const close = async () => {
    uploadSession.abort(new Error('Mesh upload session closed.'));
    for (const connection of connected?.libp2p.getConnections() ?? []) connection.abort(new Error('Mesh session closed.'));
    await node.stop();
    await closeStores();
  };
  try {await node.start();} catch (error) {await close(); throw error;}
  return {
    snapshotBlocks: () => blocks instanceof ReceivedBlocks ? blocks.snapshotBlocks() : [],
    restore: async (dag, signal) => {for (const block of dag) {signal.throwIfAborted(); await blocks.put(CID.parse(block.cid), block.bytes, {signal});}},
    add: async (bytes, signal) => (await fs.addBytes(bytes, {signal, cidVersion: 1, rawLeaves: true, chunker: fixedSize({chunkSize: 262144})})).toString(),
    pin: (cid, signal) => pins.pin(cid, signal),
    unpin: cid => pins.unpin(cid),
    isPinned: cid => pins.isPinned(cid),
    collect: () => node.gc(),
    read: (cid, signal) => fs.cat(CID.parse(cid), {signal}),
    routes: () => (connected?.libp2p.getMultiaddrs() ?? []).map(address => address.toString()).filter(address => isSnapshotRoute(address) && address.includes('/webrtc/')).slice(0, 3),
    dial: async (route, signal) => {if (!connected) throw new Error('The mesh node is paused.'); await connected.libp2p.dial(multiaddr(route), {signal});},
    close
  };
};

/** Persistent contributors and disposable receive-only readers have separate stores. */
export class BrowserIpfs {
  readonly #reservations: Reservations;
  readonly #consent: Consent;
  readonly #createNode: (contributing: boolean, offline?: boolean, download?: DownloadLimit) => Promise<MeshNode>;
  readonly #timeoutMs: number;
  readonly #resetStorage: () => Promise<void>;
  #publisher: Promise<MeshNode> | undefined;
  #reads = 0;
  #maintenance = false;
  #epoch = 0;
  readonly #pending = new Map<string, Deferred.Deferred<IpfsMirror, BoundaryError>>();
  constructor({reservations, consent, createNode, readBudget, upload = () => Promise.reject(new Error('The mesh upload scheduler is unavailable.')), resetStorage = resetBrowserStorage, timeoutMs = 60000}: {
    reservations: Reservations; consent?: Consent; createNode?: (contributing: boolean, offline?: boolean, download?: DownloadLimit) => Promise<MeshNode>;
    readBudget: (bytes: number, signal?: AbortSignal) => Promise<void>; upload?: UploadFrame; resetStorage?: () => Promise<void>; timeoutMs?: number;
  }) {
    this.#reservations = reservations; this.#consent = consent ?? consentStore();
    this.#createNode = createNode ?? ((contributing, offline, download) => createBrowserNode(contributing, offline, download, readBudget, upload)); this.#timeoutMs = timeoutMs;
    this.#resetStorage = resetStorage;
  }
  async #contributor() {
    const epoch = this.#epoch;
    if (await this.#reservations.quarantined()) throw new Error('A disabled contribution needs cleanup. Retry stopping that file or reset contributions.');
    if (epoch !== this.#epoch || this.#maintenance) throw new Error('Contribution stopped. Your saved copy is safe.');
    return this.#publisher ??= this.#createNode(true).catch(error => {this.#publisher = undefined; throw error;});
  }
  readonly resumeEffect = Effect.fn('BrowserIpfs.resume')(function*(this: BrowserIpfs) {
    const epoch = this.#epoch;
    const enabled = yield* io(() => this.#consent.get());
    if (enabled && epoch === this.#epoch && !this.#maintenance) yield* io(() => this.#contributor());
  });
  readonly #closePublisher = Effect.fn('BrowserIpfs.closePublisher')(function*(this: BrowserIpfs) {
    const node = this.#publisher;
    if (node) yield* io(async () => (await node).close());
    this.#publisher = undefined;
  });
  readonly #stop = Effect.fn('BrowserIpfs.stop')(function*(this: BrowserIpfs) {
    const paused = yield* Effect.exit(io(() => this.#consent.set(false)));
    yield* this.#closePublisher();
    if (Exit.isFailure(paused)) return yield* pauseNotSaved(paused.cause);
  });
  readonly pauseEffect = Effect.fn('BrowserIpfs.pause')(function*(this: BrowserIpfs) {
    return yield* Effect.scoped(Effect.gen({self: this}, function*() {
      yield* Effect.acquireRelease(Effect.suspend(() => this.#pending.size || this.#reads || this.#maintenance
        ? reject('Wait for the current mesh operation to finish.') : Effect.sync(() => {this.#maintenance = true; this.#epoch++;})),
        () => Effect.sync(() => {this.#maintenance = false;}));
      yield* this.#stop();
    })).pipe(Effect.uninterruptible);
  });
  readonly #mirror = Effect.fn('BrowserIpfs.pinSnapshot')(function*(this: BrowserIpfs, copy: ArticleCopy) {
    const epoch = this.#epoch;
    const canonical = yield* io(() => decodeArticle(copy.bytes, {expected: copy}));
    if (copy.knownCid !== undefined && !isSnapshotCid(copy.knownCid)) return yield* reject('Invalid saved snapshot CID.');
    if (copy.dag && !copy.knownCid) return yield* reject('The snapshot graph has no original CID.');
    const dag = copy.dag ? yield* io(signal => validateSnapshotDag(copy.knownCid ?? '', copy.dag, canonical.bytes, signal)) : undefined;
    let intendedCid = copy.knownCid ?? '';
    if (!dag) {
      const cid = yield* io(async signal => (await unixfs({blockstore: new BlackHoleBlockstore()}).addBytes(canonical.bytes,
        {signal, cidVersion: 1, rawLeaves: true, chunker: fixedSize({chunkSize: 262144})})).toString());
      if (copy.knownCid && cid !== copy.knownCid) return yield* reject('The original snapshot layout is unavailable. Download this exact copy again before contributing; your offline copy and original CID are safe.');
      intendedCid = cid;
    }
    if (epoch !== this.#epoch || this.#maintenance) return yield* reject('Contribution stopped. Your saved copy is safe.');
    let created = false, importStarted = false;
    let importing: Promise<string> | undefined;
    let pinning: Promise<void> | undefined;
    return yield* Effect.gen({self: this}, function*() {
      created = yield* Effect.tryPromise({try: () => this.#reservations.reserve(canonical.blobHash, canonical.size, intendedCid),
        catch: cause => cause instanceof IpfsQuotaError ? cause : BoundaryError.from(cause)});
      const node = yield* io(() => this.#contributor());
      importStarted = true;
      const cid = yield* io(signal => (importing = (async () => {
        if (dag) {
          if (!node.restore) throw new Error('This mesh adapter cannot restore the original snapshot.');
          await node.restore(dag, signal); return intendedCid;
        }
        const imported = await node.add(canonical.bytes, signal);
        if (copy.knownCid && imported !== copy.knownCid)
          throw new Error('The original snapshot layout is unavailable. Download this exact copy again before contributing; your offline copy and original CID are safe.');
        return imported;
      })()));
      if (!isSnapshotCid(cid)) return yield* reject('The browser node returned an invalid snapshot CID.');
      yield* io(() => this.#reservations.reserve(canonical.blobHash, canonical.size, cid));
      yield* io(signal => (pinning = node.pin(cid, signal)));
      if (!(yield* io(() => node.isPinned(cid)))) return yield* reject('The browser node did not confirm the snapshot pin.');
      if (epoch !== this.#epoch || this.#maintenance) return yield* reject('Contribution stopped. Your saved copy is safe.');
      yield* io(() => this.#consent.set(true));
      let routes = node.routes();
      while (!routes.length) {
        if (epoch !== this.#epoch || this.#maintenance) return yield* reject('Contribution stopped. Your saved copy is safe.');
        yield* Effect.sleep(250); routes = node.routes();
      }
      if (epoch !== this.#epoch || this.#maintenance) return yield* reject('Contribution stopped. Your saved copy is safe.');
      return {cid, uri: `ipfs://${cid}`, size: canonical.size, routes};
    }).pipe(Effect.onExit(exit => Effect.gen({self: this}, function*() {
      const pendingWrite = pinning ?? importing;
      if (pendingWrite) yield* Effect.promise(() => pendingWrite.then(() => undefined, () => undefined));
      if (created && !importStarted && Exit.isFailure(exit))
        yield* io(() => this.#reservations.release(canonical.blobHash));
    })));
  });
  readonly mirrorEffect = Effect.fn('BrowserIpfs.mirror')(function*(this: BrowserIpfs, copy: ArticleCopy) {
    const {owner, pending} = yield* Effect.sync(() => {
      if (this.#maintenance) return {owner: false, pending: null};
      const existing = this.#pending.get(copy.blobHash);
      if (existing) return {owner: false, pending: existing};
      if (this.#pending.size || this.#reads) return {owner: false, pending: null};
      const pending = Deferred.makeUnsafe<IpfsMirror, BoundaryError>(); this.#pending.set(copy.blobHash, pending);
      return {owner: true, pending};
    });
    if (!pending) return yield* reject('Wait for the current mesh operation to finish.');
    if (!owner) {
      const result = yield* Deferred.await(pending);
      if (copy.knownCid && result.cid !== copy.knownCid) return yield* reject('The pending contribution belongs to another snapshot layout.');
      return result;
    }
    return yield* this.#mirror(copy).pipe(
      Effect.timeoutOrElse({duration: this.#timeoutMs, orElse: () => reject('Preservation did not finish. Your saved copy is safe; try again.')}),
      Effect.mapError(error => BoundaryError.from(error, 'Could not preserve on IPFS. ' + error.message)),
      Effect.onExit(exit => Deferred.done(pending, exit).pipe(Effect.asVoid)),
      Effect.ensuring(Effect.sync(() => {this.#pending.delete(copy.blobHash);})));
  });
  readonly readEffect = Effect.fn('BrowserIpfs.read')(function*(this: BrowserIpfs, listing: Listing,
    {budget, routes = listing.routes}: {budget?: {remainingBytes: number}; routes?: readonly string[]} = {}
  ): Effect.fn.Return<ArticleCopy, BoundaryError> {
    if (!isSnapshotCid(listing.cid) || !/^[a-f0-9]{64}$/.test(listing.blobHash) ||
      !Number.isSafeInteger(listing.size) || listing.size < 1 || listing.size > MAX_ARTICLE_BYTES)
      return yield* reject('Invalid article file reference.');
    const safeRoutes = yield* Schema.decodeUnknownEffect(ReaderRoutes)(routes).pipe(Effect.mapError(cause => BoundaryError.from(cause, 'Invalid mesh peer routes.')));
    if (budget && (!Number.isSafeInteger(budget.remainingBytes) || budget.remainingBytes < listing.size))
      return yield* reject('The article search reached its download limit.');
    return yield* Effect.scoped(Effect.gen({self: this}, function*() {
      yield* Effect.acquireRelease(Effect.suspend(() => this.#reads >= 2 || this.#pending.size || this.#maintenance
        ? reject('Wait for the current mesh operation to finish.') : Effect.sync(() => {this.#reads++;})),
        () => Effect.sync(() => {this.#reads--;}));
      const node = yield* Effect.acquireRelease(io(() => this.#createNode(false, false, {maximumBytes: listing.size + MAX_IPFS_DAG_OVERHEAD, ...(budget ? {budget} : {})})), node => Effect.promise(() => node.close()));
      const rtcRoutes = safeRoutes.filter(route => route.includes('/webrtc/'));
      yield* Effect.forEach(rtcRoutes.length ? rtcRoutes : safeRoutes,
        route => io(signal => node.dial(route, signal)).pipe(
          Effect.timeoutOrElse({duration: 8000, orElse: () => reject('The contributing peer did not respond.')}),
          Effect.catch(() => Effect.void)), {concurrency: 2});
      const bytes = yield* io(async signal => {
        const bytes = new Uint8Array(listing.size); let size = 0;
        for await (const chunk of node.read(listing.cid, signal)) {
          size += chunk.length;
          if (size > listing.size) throw new Error('The snapshot exceeds its declared file size.');
          bytes.set(chunk, size - chunk.length);
        }
        if (size !== listing.size) throw new Error('The article file size does not match its listing.');
        return bytes;
      });
      const copy = yield* io(() => decodeArticle(bytes, {expected: listing}));
      for (const field of ['url','title','byline','capturedAt'] as const)
        if (copy.article[field] !== listing[field]) return yield* reject('The article metadata does not match its listing.');
      const captured = node.snapshotBlocks?.();
      const dag = captured ? yield* io(signal => validateSnapshotDag(listing.cid, captured, bytes, signal)) : undefined;
      return {...copy, knownCid: listing.cid, ...(dag ? {dag} : {})};
    }).pipe(Effect.timeoutOrElse({duration: this.#timeoutMs, orElse: () => reject('Article download timed out.')})));
  });
  readonly #remove = Effect.fn('BrowserIpfs.removePins')(function*(this: BrowserIpfs, blobHash?: string, disable = false) {
    return yield* Effect.scoped(Effect.gen({self: this}, function*() {
      yield* Effect.acquireRelease(Effect.suspend(() => this.#pending.size || this.#reads || this.#maintenance
        ? reject('Wait for the current mesh operation to finish.') : Effect.sync(() => {this.#maintenance = true; this.#epoch++;})),
        () => Effect.sync(() => {this.#maintenance = false;}));
      yield* Effect.gen({self: this}, function* () {
        if (disable && blobHash !== undefined) {
          yield* io(() => this.#reservations.setDisabled(blobHash, true));
        }
        const records = yield* io(() => this.#reservations.list());
        const selected = blobHash === undefined ? records : records.filter(record => record.blobHash === blobHash);
        if (!selected.length && blobHash !== undefined) return;
        if (selected.length || blobHash === undefined) {
          const publisher = this.#publisher;
          const node = publisher ? yield* io(() => publisher) :
            yield* Effect.acquireRelease(io(() => this.#createNode(true, true)), node => Effect.promise(() => node.close()));
          for (const record of selected) {
            const cid = record.cid;
            if (cid && (yield* io(() => node.isPinned(cid)))) yield* io(() => node.unpin(cid));
          }
          yield* io(() => node.collect());
          for (const record of selected) yield* io(() => this.#reservations.release(record.blobHash));
        }
        if (selected.length === records.length) {
          yield* this.#stop();
        }
      }).pipe(Effect.catch(error => Effect.gen({self: this}, function* () {
        if (disable) yield* this.#stop();
        return yield* Effect.fail(error);
      })));
    })).pipe(Effect.uninterruptible);
  });
  readonly disableEffect = Effect.fn('BrowserIpfs.disable')(function*(this: BrowserIpfs, blobHash: string) {
    yield* this.#remove(blobHash, true);
  });
  readonly enableEffect = Effect.fn('BrowserIpfs.enable')(function*(this: BrowserIpfs, blobHash: string) {
    yield* Effect.scoped(Effect.gen({self: this}, function* () {
      yield* Effect.acquireRelease(Effect.suspend(() => this.#maintenance || this.#pending.size
        ? reject('Wait for the current mesh operation to finish.') : Effect.sync(() => {this.#maintenance = true; this.#epoch++;})),
        () => Effect.sync(() => {this.#maintenance = false;}));
      yield* io(() => this.#reservations.setDisabled(blobHash, false));
    })).pipe(Effect.uninterruptible);
  });
  readonly forgetEffect = Effect.fn('BrowserIpfs.forget')(function*(this: BrowserIpfs, blobHash: string) {
    yield* this.#remove(blobHash);
  });
  readonly clearEffect = Effect.fn('BrowserIpfs.clear')(function*(this: BrowserIpfs) {
    yield* this.#remove();
  });
  readonly resetEffect = Effect.fn('BrowserIpfs.reset')(function*(this: BrowserIpfs) {
    return yield* Effect.scoped(Effect.gen({self: this}, function*() {
      yield* Effect.acquireRelease(Effect.suspend(() => this.#maintenance || this.#reads
        ? reject('Wait for the current mesh operation to finish.') : Effect.sync(() => {this.#maintenance = true; this.#epoch++;})),
        () => Effect.sync(() => {this.#maintenance = false;}));
      // Pause as early as possible, but a failed write must not leave the node running.
      yield* Effect.exit(io(() => this.#consent.set(false)));
      // Pin finalizers join non-cancelable native writes before completing these results.
      for (const pending of this.#pending.values())
        yield* Effect.exit(Deferred.await(pending)).pipe(Effect.asVoid);
      yield* this.#closePublisher();
      // Durable confirmation follows all stale writes and physical node closure.
      yield* io(() => this.#consent.set(false)).pipe(Effect.mapError(pauseNotSaved));
      yield* io(() => this.#resetStorage());
      for (const record of yield* io(() => this.#reservations.list()))
        yield* io(() => this.#reservations.release(record.blobHash));
    })).pipe(Effect.uninterruptible);
  });
}
