import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash, randomBytes} from 'node:crypto';
import {Effect} from 'effect';
import {createHeliaLight} from 'helia';
import {withLibp2pLight} from '@helia/libp2p';
import {withBitswap} from '@helia/bitswap';
import {unixfs} from '@helia/unixfs';
import {fixedSize} from 'ipfs-unixfs-importer/chunker';
import {MemoryBlockstore} from 'blockstore-core';
import {MemoryDatastore} from 'datastore-core';
import {webSockets} from '@libp2p/websockets';
import {noise} from '@libp2p/noise';
import {yamux} from '@libp2p/yamux';
import {identify} from '@libp2p/identify';
import {IpfsUploadPacer} from '../src/transport/ipfs.ts';

const paced = (pacer: IpfsUploadPacer, bytes: number, frame: () => boolean, signal?: AbortSignal) => Effect.runPromise(pacer.sendEffect(bytes, frame, signal), {signal});
const delay = (milliseconds: number) => Effect.runPromise(Effect.sleep(milliseconds));
await test('upload permit encloses actual send, bounds frames/queue, and never accumulates idle credit', async () => {
  let now = 0;
  const waits: number[] = [], sent: number[] = [];
  const pacer = new IpfsUploadPacer({now: () => now, wait: milliseconds => Effect.sync(() => {waits.push(milliseconds); now += milliseconds;})});
  await paced(pacer, 512 * 1024, () => {sent.push(now); now += 5000; return false;});
  await paced(pacer, 512 * 1024, () => {sent.push(now); return true;});
  now += 10000;
  await paced(pacer, 512 * 1024, () => {sent.push(now); return true;});
  await paced(pacer, 512 * 1024, () => {sent.push(now); return true;});
  assert.deepEqual(sent, [0, 7000, 17000, 19000]);
  assert.deepEqual(waits, [0, 2000, 0, 2000]);
  await assert.rejects(paced(pacer, 512 * 1024 + 1, () => {throw new Error('must not send');}));
  const abort = new AbortController(); abort.abort();
  await assert.rejects(paced(pacer, 1, () => {throw new Error('must not send');}, abort.signal));
});
await test('queued upload cancellation cannot send later or release another send permit', async () => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let sent = 0;
  const pacer = new IpfsUploadPacer({wait: () => Effect.promise(async () => {entered.resolve(); await release.promise;})});
  const first = paced(pacer, 1, () => {sent++; return true;});
  await entered.promise;
  const abort = new AbortController();
  const second = paced(pacer, 1, () => {sent++; return true;}, abort.signal);
  const cancelled = assert.rejects(second);
  await assert.rejects(paced(pacer, 1, () => true), /queue is full/);
  abort.abort(); await cancelled;
  release.resolve(); await first; await delay(10);
  assert.equal(sent, 1);
});

await test('session pause aborts an active pacing timer and no queued frame is sent afterward', async () => {
  const pacer = new IpfsUploadPacer(), session = new AbortController();
  let sends = 0;
  await paced(pacer, 512 * 1024, () => {sends++; return true;});
  const queued = paced(pacer, 512 * 1024, () => {sends++; return true;}, session.signal);
  const rejected = assert.rejects(queued);
  await delay(10); session.abort(); await rejected;
  await delay(20); assert.equal(sends, 1);
});

type SendFrame = (bytes: number, send: () => boolean, options: {signal?: AbortSignal}) => Promise<boolean>;
class ObservedBlocks extends MemoryBlockstore {
  readonly arrivals: {bytes: number; at: number}[] = [];
  override async put(...args: Parameters<MemoryBlockstore['put']>) {
    const [cid, source, options] = args;
    const chunks: Uint8Array[] = []; let size = 0;
    for await (const bytes of source instanceof Uint8Array ? [source] : source) {chunks.push(bytes); size += bytes.length;}
    const block = new Uint8Array(size); let offset = 0;
    for (const chunk of chunks) {block.set(chunk, offset); offset += chunk.length;}
    const result = await super.put(cid, block, options);
    this.arrivals.push({bytes: size, at: performance.now()});
    return result;
  }
}
const native = (blocks: MemoryBlockstore, sendFrame?: SendFrame) => withBitswap(withLibp2pLight(createHeliaLight({
  blockstore: blocks, datastore: new MemoryDatastore(), routers: []
}), {addresses: {listen: sendFrame ? ['/ip4/127.0.0.1/tcp/0/ws'] : []}, peerDiscovery: [],
  transports: [webSockets()], connectionEncrypters: [noise()], streamMuxers: [yamux()], services: {identify: identify()}
}), {sendFrame, maxOutgoingMessageSize: 512 * 1024, maxIncomingMessageSize: 512 * 1024,
  messageSendConcurrency: 2, sendBlocksMaxQueueLength: 4, sendBlocksTimeout: 10000});

await test('native concurrent receivers obey aggregate encoded-frame pacing and complete exact payloads', {timeout: 30000}, async () => {
  const pacer = new IpfsUploadPacer(), sends: {bytes: number; at: number}[] = [];
  const publisher = native(new MemoryBlockstore(), (bytes, send, options) => paced(pacer, bytes, () => {
    sends.push({bytes, at: performance.now()}); return send();
  }, options.signal));
  const stores = [new ObservedBlocks(), new ObservedBlocks()];
  const readers = stores.map(store => native(store));
  try {
    await publisher.start();
    const source = randomBytes(1024 * 1024);
    const root = await unixfs(publisher).addBytes(source, {cidVersion: 1, rawLeaves: true, chunker: fixedSize({chunkSize: 262144})});
    await Promise.all(readers.map(async reader => {await reader.start(); await reader.libp2p.dial(publisher.libp2p.getMultiaddrs().at(0) ?? assert.fail('publisher has no address'));}));
    const expected = createHash('sha256').update(source).digest('hex');
    await Promise.all(readers.map(async reader => {
      const hash = createHash('sha256'); let size = 0;
      for await (const bytes of unixfs(reader).cat(root, {signal: AbortSignal.timeout(20000)})) {hash.update(bytes); size += bytes.length;}
      assert.equal(size, source.length); assert.equal(hash.digest('hex'), expected);
    }));
    assert.ok(sends.length >= 8);
    const arrivals = stores.flatMap(store => store.arrivals).sort((a, b) => a.at - b.at);
    for (const observations of [sends, arrivals]) for (let i = 0; i < observations.length; i++) {
      let bytes = 0;
      for (let j = i; j < observations.length; j++) {
        bytes += (observations[j] ?? assert.fail()).bytes;
        assert.ok(bytes <= 512 * 1024 + 256 * 1024 * ((observations[j] ?? assert.fail()).at - (observations[i] ?? assert.fail()).at) / 1000,
          'aggregate native send/receive envelope exceeded');
      }
    }
  } finally {for (const node of [...readers, publisher]) await node.stop();}
});
await test('native rejected hook and session-aborted queued frame never reach a receiver', {timeout: 10000}, async () => {
  for (const failure of ['reject', 'abort', 'stop'] as const) {
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const session = new AbortController(); let sent = 0;
    const pacer = new IpfsUploadPacer();
    const publisher = native(new MemoryBlockstore(), async (bytes, send, options) => {
      entered.resolve(); await release.promise;
      if (failure === 'reject') throw new Error('fixture hook rejected');
      return paced(pacer, bytes, () => {const writable = send(); sent++; return writable;}, AbortSignal.any([session.signal, ...(options.signal ? [options.signal] : [])]));
    });
    const store = new ObservedBlocks(), reader = native(store);
    try {
      await publisher.start();
      const root = await unixfs(publisher).addBytes(randomBytes(65536), {cidVersion: 1, rawLeaves: true});
      await reader.start(); await reader.libp2p.dial(publisher.libp2p.getMultiaddrs().at(0) ?? assert.fail('publisher has no address'));
      const read = (async () => {for await (const bytes of unixfs(reader).cat(root, {signal: AbortSignal.timeout(500)})) void bytes;})();
      const rejected = assert.rejects(read);
      await entered.promise;
      if (failure === 'stop') await publisher.stop();
      else session.abort();
      release.resolve();
      await rejected; await delay(20);
      assert.equal(sent, 0); assert.equal(store.arrivals.length, 0);
    } finally {release.resolve(); session.abort(); await reader.stop(); await publisher.stop();}
  }
});
