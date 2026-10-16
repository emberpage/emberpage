import test from 'node:test';
import assert from 'node:assert/strict';
import {Effect} from 'effect';
import {randomBytes, createHash} from 'node:crypto';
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
import {createIpfsConnectionGater} from '../src/transport/ipfs.ts';

const delay = (milliseconds: number) => Effect.runPromise(Effect.sleep(milliseconds));
type Metrics = ReturnType<NonNullable<Parameters<typeof withLibp2pLight>[1]['metrics']>>;
class HeldFrames {
  holding = true;
  entered = 0;
  aborted = 0;
  sent = 0;
  readonly releases = new Set<() => void>();
  async send(_bytes: number, send: () => boolean, options: {signal?: AbortSignal}) {
    this.entered++;
    if (this.holding) await new Promise<void>((resolve, reject) => {
      const release = () => {options.signal?.removeEventListener('abort', abort); this.releases.delete(release); resolve();};
      const abort = () => {this.releases.delete(release); this.aborted++; reject(new Error('Held native send aborted'));};
      this.releases.add(release);
      if (options.signal?.aborted) abort(); else options.signal?.addEventListener('abort', abort, {once: true});
    });
    options.signal?.throwIfAborted(); this.sent++; return send();
  }
  release() {this.holding = false; for (const release of this.releases) release();}
}
const native = (contributing: boolean, metrics?: Metrics, frames?: HeldFrames) => withBitswap(withLibp2pLight(createHeliaLight({
  blockstore: new MemoryBlockstore(), datastore: new MemoryDatastore(), routers: [], metrics
}), {
  addresses: {listen: ['/ip4/127.0.0.1/tcp/0/ws']}, peerDiscovery: [],
  connectionGater: {...createIpfsConnectionGater(contributing), denyDialMultiaddr: () => false},
  connectionManager: {maxConnections: contributing ? 12 : 4, maxParallelDials: 2, maxDialQueueLength: 12, inboundConnectionThreshold: 1000},
  transports: [webSockets()], connectionEncrypters: [noise()], streamMuxers: [yamux()], services: {identify: identify()}
}), {maxInboundStreams: 4, maxOutboundStreams: 4, maxWantlistSize: 64,
  maxIncomingMessageSize: 524288, maxOutgoingMessageSize: 524288, sendBlocksMaxQueueLength: 4,
  messageSendConcurrency: 2, sendBlocksTimeout: 10000,
  ...(frames ? {sendFrame: frames.send.bind(frames)} : {})
});

await test('native control sends leave disconnected peers without disturbing healthy sends; stop settles queued recipients', {timeout: 15000}, async () => {
  const calculators = new Map<string, () => Record<string, number>>();
  const noop = {update() {}, increment() {}, decrement() {}, reset() {}, observe() {}, timer() {return () => {};}};
  const metrics: Metrics = {
    registerMetric: () => noop, registerCounter: () => noop, registerCounterGroup: () => noop,
    registerHistogram: () => noop, registerHistogramGroup: () => noop, registerSummary: () => noop, registerSummaryGroup: () => noop,
    registerMetricGroup(name, options) {
      if (options && 'calculate' in options && typeof options.calculate === 'function') {
        const calculate = options.calculate;
        calculators.set(name, () => {const value = calculate(); assert(!(value instanceof Promise)); return value;});
      }
      return noop;
    }, trackMultiaddrConnection() {}, trackProtocolStream() {}, traceFunction: <F>(_name: string, fn: F) => fn, createTrace() {}
  };
  const frames = new HeldFrames(), publisher = native(true, metrics, frames), readers = Array.from({length: 4}, () => native(false));
  const queue = () => calculators.get('helia_bitswap_message_send_queue')?.() ?? assert.fail('Native send queue metric missing');
  const jobs: Promise<boolean>[] = [], cancels: AbortController[] = [];
  let interval: ReturnType<typeof setInterval> | undefined, runningPeak = 0, lateTargetConnections = 0;
  try {
    await publisher.start(); for (const reader of readers) await reader.start();
    const endpoint = publisher.libp2p.getMultiaddrs()[0] ?? assert.fail();
    const bytes = randomBytes(40000), expected = createHash('sha256').update(bytes).digest('hex');
    const root = await unixfs(publisher).addBytes(bytes, {cidVersion: 1, rawLeaves: true, chunker: fixedSize({chunkSize: 262144})});
    const fetch = (node: ReturnType<typeof native>, cid: typeof root, exact?: string) => {
      const abort = new AbortController(); cancels.push(abort);
      const job = (async () => {
        const hash = createHash('sha256'); let size = 0;
        for await (const chunk of unixfs(node).cat(cid, {signal: abort.signal})) {hash.update(chunk); size += chunk.length;}
        if (exact) {assert.equal(size, bytes.length); assert.equal(hash.digest('hex'), exact);}
        return true;
      })().then(value => value, () => false);
      jobs.push(job); return job;
    };
    interval = setInterval(() => {runningPeak = Math.max(runningPeak, queue().running ?? 0);}, 1);
    for (const reader of readers.slice(0, 3)) {await reader.libp2p.dial(endpoint); void fetch(reader, root, expected);}
    for (let attempt = 0; attempt < 200 && queue().size !== 3; attempt++) await delay(5);
    assert.deepEqual(queue(), {size: 3, running: 2, queued: 1}); assert.equal(frames.releases.size, 2);
    const first = readers[0] ?? assert.fail(), target = readers[3] ?? assert.fail();
    const localRoot = await unixfs(first).addBytes(randomBytes(20000), {cidVersion: 1, rawLeaves: true, chunker: fixedSize({chunkSize: 262144})});
    const local = fetch(publisher, localRoot); await delay(40);
    await target.libp2p.dial(endpoint); void fetch(target, root, expected); await delay(50);
    const before = queue().size ?? 0; assert.ok(before >= 5);
    for (const connection of target.libp2p.getConnections()) await connection.close({signal: AbortSignal.timeout(1000)});
    cancels.at(-1)?.abort();
    for (let attempt = 0; attempt < 100 && (queue().size ?? 0) >= before; attempt++) await delay(5);
    assert.ok((queue().size ?? 0) < before, 'Disconnected control recipient must be removed while healthy frames remain held');
    assert.equal(queue().running, 2); assert.equal(frames.releases.size, 2); assert.equal(frames.aborted, 0);
    publisher.libp2p.addEventListener('connection:open', event => {if (event.detail.remotePeer.equals(target.libp2p.peerId)) lateTargetConnections++;});
    cancels[3]?.abort(); frames.release();
    assert.deepEqual(await Promise.all(jobs.slice(0, 3)), [true, true, true]);
    assert.equal(await Promise.race([local, delay(500).then(() => 'pending')]), false);
    await delay(50); assert.equal(lateTargetConnections, 0); assert.ok(runningPeak <= 2);
    // Stop with another owned local want queued behind held native data sends.
    frames.holding = true;
    const another = await unixfs(publisher).addBytes(randomBytes(40000), {cidVersion: 1, rawLeaves: true, chunker: fixedSize({chunkSize: 262144})});
    for (const reader of readers.slice(0, 3)) void fetch(reader, another);
    for (let attempt = 0; attempt < 100 && frames.releases.size < 2; attempt++) await delay(5);
    const stopRoot = await unixfs(first).addBytes(randomBytes(20000), {cidVersion: 1, rawLeaves: true, chunker: fixedSize({chunkSize: 262144})});
    const pending = fetch(publisher, stopRoot); await delay(40);
    const sentBeforeStop = frames.sent;
    await publisher.stop(); for (const cancel of cancels) cancel.abort();
    for (let attempt = 0; attempt < 100 && queue().size !== 0; attempt++) await delay(5);
    assert.deepEqual(queue(), {size: 0, running: 0, queued: 0});
    assert.equal(await Promise.race([pending, delay(500).then(() => 'pending')]), false, 'Queued stop joins must settle');
    frames.release(); await delay(20); assert.equal(frames.sent, sentBeforeStop);
  } finally {
    if (interval) clearInterval(interval); frames.release(); for (const cancel of cancels) cancel.abort();
    await publisher.stop(); for (const reader of readers) await reader.stop();
    await Promise.race([Promise.all(jobs), delay(500)]);
  }
});
