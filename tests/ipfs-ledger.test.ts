import test from 'node:test';
import assert from 'node:assert/strict';
import {Effect} from 'effect';
import {createHash, randomBytes} from 'node:crypto';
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
class HeldBlocks extends MemoryBlockstore {
  hold = false;
  pending = 0;
  started = 0;
  aborted = 0;
  readonly releases = new Set<() => void>();
  override async *get(...args: Parameters<MemoryBlockstore['get']>) {
    const signal = args[1]?.signal;
    if (this.hold) {
      this.started++; this.pending++;
      try {
        await new Promise<void>((resolve, reject) => {
          const release = () => {signal?.removeEventListener('abort', abort); this.releases.delete(release); resolve();};
          const abort = () => {this.releases.delete(release); this.aborted++; reject(new Error('Held block read aborted', {cause: signal?.reason}));};
          this.releases.add(release);
          if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, {once: true});
        });
      } finally {this.pending--;}
    }
    yield* super.get(...args);
  }
  release() {this.hold = false; for (const release of this.releases) release();}
}
const native = (blocks: MemoryBlockstore, contributing: boolean, onSend: () => void) => withBitswap(withLibp2pLight(createHeliaLight({
  blockstore: blocks, datastore: new MemoryDatastore(), routers: []
}), {
  addresses: {listen: ['/ip4/127.0.0.1/tcp/0/ws']}, peerDiscovery: [],
  connectionGater: {...createIpfsConnectionGater(contributing), denyDialMultiaddr: () => false},
  connectionManager: {maxConnections: contributing ? 12 : 4, maxParallelDials: 2, maxDialQueueLength: 12, inboundConnectionThreshold: 1000},
  transports: [webSockets()], connectionEncrypters: [noise()], streamMuxers: [yamux()], services: {identify: identify()}
}), {maxInboundStreams: 4, maxOutboundStreams: 4, maxWantlistSize: 64,
  maxIncomingMessageSize: 524288, maxOutgoingMessageSize: 524288, sendBlocksMaxQueueLength: 4,
  messageSendConcurrency: 2, sendBlocksTimeout: 10000,
  sendFrame: (_bytes, send, options) => {options.signal?.throwIfAborted(); onSend(); return Promise.resolve(send());}
});

await test('native disconnected ledgers abort held reads and never send or redial after release; new same-peer work survives', {timeout: 15000}, async () => {
  const blocks = new HeldBlocks(); let sends = 0;
  const publisher = native(blocks, true, () => {sends++;}), reader = native(new MemoryBlockstore(), false, () => {});
  const jobs: Promise<unknown>[] = [], controllers: AbortController[] = [];
  try {
    await publisher.start(); await reader.start();
    const endpoint = publisher.libp2p.getMultiaddrs()[0] ?? assert.fail('Publisher listener missing');
    const root = await unixfs(publisher).addBytes(randomBytes(40000), {cidVersion: 1, rawLeaves: true, chunker: fixedSize({chunkSize: 262144})});
    blocks.hold = true;
    for (let wave = 0; wave < 5; wave++) {
      await reader.libp2p.dial(endpoint, {signal: AbortSignal.timeout(2000)});
      const abort = new AbortController(); controllers.push(abort);
      jobs.push((async () => {for await (const bytes of unixfs(reader).cat(root, {signal: abort.signal})) void bytes;})().then(() => true, () => false));
      for (let attempt = 0; attempt < 100 && blocks.started < wave + 1; attempt++) await delay(5);
      assert.equal(blocks.started, wave + 1); assert.equal(blocks.pending, 1);
      for (const connection of reader.libp2p.getConnections()) await connection.close({signal: AbortSignal.timeout(1000)});
      abort.abort(new Error('Synthetic disconnected read canceled'));
      for (let attempt = 0; attempt < 100 && blocks.pending > 0; attempt++) await delay(5);
      assert.equal(blocks.pending, 0); assert.equal(blocks.aborted, wave + 1);
      await jobs[wave]; await delay(20);
    }
    assert.equal(publisher.libp2p.getConnections().length, 0); assert.equal(sends, 0);
    blocks.release(); await delay(100);
    assert.equal(sends, 0, 'Releasing former reads must not let deleted ledgers send');
    assert.equal(publisher.libp2p.getConnections().length, 0, 'Deleted ledger cannot redial disconnected peer');
    // New work on the same peer pair remains owned; old completion must not stop the new ledger.
    const bytes = randomBytes(65536), healthy = await unixfs(publisher).addBytes(bytes, {cidVersion: 1, rawLeaves: true, chunker: fixedSize({chunkSize: 262144})});
    await reader.libp2p.dial(endpoint, {signal: AbortSignal.timeout(2000)});
    let size = 0; const hash = createHash('sha256');
    for await (const chunk of unixfs(reader).cat(healthy, {signal: AbortSignal.timeout(2000)})) {size += chunk.length; hash.update(chunk);}
    assert.equal(size, bytes.length); assert.equal(hash.digest('hex'), createHash('sha256').update(bytes).digest('hex'));
    assert.ok(sends > 0); assert.equal(blocks.pending, 0);
  } finally {
    blocks.release(); for (const controller of controllers) controller.abort(); await Promise.all(jobs);
    await reader.stop(); await publisher.stop();
  }
});
