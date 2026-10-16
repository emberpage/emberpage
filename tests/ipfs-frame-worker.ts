import {BoundaryError} from '../src/domain/errors.ts';
import {parentPort} from 'node:worker_threads';
import assert from 'node:assert/strict';
import {randomBytes, createHash} from 'node:crypto';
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

const maximum = 512 * 1024;
const frames: number[] = [];
const native = (publisher: boolean) => withBitswap(withLibp2pLight(createHeliaLight({
  blockstore: new MemoryBlockstore(), datastore: new MemoryDatastore(), routers: []
}), {addresses: {listen: publisher ? ['/ip4/127.0.0.1/tcp/0/ws'] : []}, peerDiscovery: [],
  transports: [webSockets()], connectionEncrypters: [noise()], streamMuxers: [yamux()], services: {identify: identify()}
}), {maxOutgoingMessageSize: maximum, maxIncomingMessageSize: maximum, messageSendConcurrency: 2,
  sendBlocksMaxQueueLength: 4, sendBlocksTimeout: 1000,
  ...(publisher ? {sendFrame: (bytes: number, send: () => boolean, options: {signal?: AbortSignal}) => {
    options.signal?.throwIfAborted(); assert.ok(bytes <= maximum); frames.push(bytes); return Promise.resolve(send());
  }} : {})});

await Effect.runPromise(Effect.tryPromise({try: async () => {
  const publisher = native(true), reader = native(false);
  try {
    await publisher.start(); await reader.start();
    await reader.libp2p.dial(publisher.libp2p.getMultiaddrs()[0] ?? assert.fail('Missing native listener'));
    const add = (bytes: Uint8Array) => unixfs(publisher).addBytes(bytes, {
      cidVersion: 1, rawLeaves: true, chunker: fixedSize({chunkSize: bytes.length})
    });
    const transfer = async (bytes: Uint8Array) => {
      const cid = await add(bytes); let size = 0; const hash = createHash('sha256');
      for await (const chunk of unixfs(reader).cat(cid, {signal: AbortSignal.timeout(1500)})) {size += chunk.length; hash.update(chunk);}
      assert.equal(size, bytes.length); assert.equal(hash.digest('hex'), createHash('sha256').update(bytes).digest('hex'));
      return cid;
    };
    await transfer(randomBytes(262144));
    assert.equal(frames.length, 1);
    const overhead = (frames[0] ?? assert.fail()) - 262144, boundary = maximum - overhead;
    frames.length = 0; await transfer(randomBytes(boundary));
    assert.deepEqual(frames, [maximum], 'Largest valid raw block must produce the exact configured frame');
    parentPort?.postMessage({stage: 'exact-boundary', boundary, overhead, encodedFrame: maximum});

    const oversized = await add(randomBytes(boundary + 1));
    const before = frames.length;
    parentPort?.postMessage({stage: 'one-byte-oversized'});
    await assert.rejects(async () => {
      for await (const chunk of unixfs(reader).cat(oversized, {signal: AbortSignal.timeout(200)})) void chunk;
    });
    assert.equal(frames.length, before, 'Unsendable block cannot reach the native send hook');

    const cancel = new AbortController();
    const pending = assert.rejects(async () => {
      for await (const chunk of unixfs(reader).cat(oversized, {signal: cancel.signal})) void chunk;
    });
    const timer = setTimeout(() => cancel.abort(), 30);
    try {await pending;} finally {clearTimeout(timer);}
    assert.equal(frames.length, before);
    const mixed = randomBytes(1024 + boundary + 1);
    const mixedRoot = await unixfs(publisher).addBytes(mixed, {cidVersion: 1, rawLeaves: true,
      chunker: async function* (source) {for await (const bytes of source) {yield bytes.subarray(0, 1024); yield bytes.subarray(1024);}}
    });
    const received: Uint8Array[] = [];
    await assert.rejects(async () => {
      for await (const bytes of unixfs(reader).cat(mixedRoot, {signal: AbortSignal.timeout(200)})) received.push(bytes);
    });
    assert.deepEqual(Buffer.concat(received), mixed.subarray(0, 1024), 'Valid partial blocks are preserved before an oversized leaf fails');
    parentPort?.postMessage({stage: 'valid-partial', bytes: 1024});
    await transfer(randomBytes(65536));
    parentPort?.postMessage({stage: 'recovered', success: true, boundary, overhead,
      exactFrame: maximum, rejectedPayload: boundary + 1, validFrames: [...frames], nodesRestarted: false});
  } finally {await reader.stop(); await publisher.stop();}
}, catch: cause => BoundaryError.from(cause)}));
