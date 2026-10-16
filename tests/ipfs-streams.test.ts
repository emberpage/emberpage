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

const protocol = '/ipfs/bitswap/1.2.0';
const delay = (milliseconds: number) => Effect.runPromise(Effect.sleep(milliseconds));
const native = (contributing: boolean, bitswap = true) => {
  const node = withLibp2pLight(createHeliaLight({blockstore: new MemoryBlockstore(), datastore: new MemoryDatastore(), routers: []}), {
    addresses: {listen: ['/ip4/127.0.0.1/tcp/0/ws']}, peerDiscovery: [],
    connectionGater: {...createIpfsConnectionGater(contributing), denyDialMultiaddr: () => false},
    connectionManager: {maxConnections: contributing ? 12 : 4, maxParallelDials: 2, maxDialQueueLength: 12, inboundConnectionThreshold: 1000},
    transports: [webSockets()], connectionEncrypters: [noise()], streamMuxers: [yamux()], services: {identify: identify()}
  });
  return bitswap ? withBitswap(node, {maxInboundStreams: 4, maxOutboundStreams: 4, maxWantlistSize: 64,
    maxIncomingMessageSize: 524288, maxOutgoingMessageSize: 524288, sendBlocksMaxQueueLength: 4, messageSendConcurrency: 2}) : node;
};

await test('native Bitswap holds four inbound/outbound streams per connection, refuses excess and recovers exact transfer', {timeout: 10000}, async context => {
  const publisher = native(true), reader = native(false), remote = native(false, false);
  let interval: ReturnType<typeof setInterval> | undefined, inboundPeak = 0, outboundPeak = 0;
  try {
    await publisher.start(); await reader.start(); await remote.start();
    // Only the remote fixture handler is permissive; publisher keeps its native Bitswap registration.
    await remote.libp2p.handle(protocol, async () => {}, {maxInboundStreams: 16, maxOutboundStreams: 16});
    const endpoint = publisher.libp2p.getMultiaddrs()[0] ?? assert.fail('Publisher listener missing');
    const attack = await reader.libp2p.dial(endpoint, {signal: AbortSignal.timeout(2000)});
    for (let attempt = 0; attempt < 100 && publisher.libp2p.getConnections(reader.libp2p.peerId).length === 0; attempt++) await delay(5);
    const incoming = publisher.libp2p.getConnections(reader.libp2p.peerId)[0] ?? assert.fail();
    const outgoing = await publisher.libp2p.dial(remote.libp2p.getMultiaddrs()[0] ?? assert.fail(), {signal: AbortSignal.timeout(2000)});
    const countInbound = () => incoming.streams.filter(stream => stream.protocol === protocol && stream.direction === 'inbound' && stream.status === 'open').length;
    const countOutbound = () => outgoing.streams.filter(stream => stream.protocol === protocol && stream.direction === 'outbound' && stream.status === 'open').length;
    const observe = () => {inboundPeak = Math.max(inboundPeak, countInbound()); outboundPeak = Math.max(outboundPeak, countOutbound());};
    interval = setInterval(observe, 1);
    const inbound = [];
    try {
      // Attacker override avoids its own outbound-four cap masking publisher inbound admission.
      for (let index = 0; index < 4; index++) inbound.push(await attack.newStream(protocol, {maxOutboundStreams: 16, signal: AbortSignal.timeout(1000)}));
      for (let attempt = 0; attempt < 100 && countInbound() !== 4; attempt++) await delay(5);
      assert.equal(countInbound(), 4); observe();
      const excess = await Promise.allSettled(Array.from({length: 4}, () => attack.newStream(protocol, {maxOutboundStreams: 16, signal: AbortSignal.timeout(1000)})));
      const excessOpen = () => excess.filter(result => result.status === 'fulfilled' && result.value.status === 'open').length;
      for (let attempt = 0; attempt < 100 && excessOpen() > 0; attempt++) await delay(5);
      assert.equal(excessOpen(), 0); assert.equal(countInbound(), 4);
      for (const stream of inbound) stream.abort(new Error('Synthetic inbound stream cancellation'));
      for (let attempt = 0; attempt < 100 && countInbound() > 0; attempt++) await delay(5);
      assert.equal(countInbound(), 0);
      const recovered = await attack.newStream(protocol, {maxOutboundStreams: 16, signal: AbortSignal.timeout(1000)});
      recovered.abort(new Error('Recovered inbound capacity released'));
    } finally {for (const stream of inbound) stream.abort(new Error('Inbound fixture cleanup'));}
    const outbound = [];
    try {
      for (let index = 0; index < 4; index++) outbound.push(await outgoing.newStream(protocol, {signal: AbortSignal.timeout(1000)}));
      assert.equal(countOutbound(), 4); observe();
      const excess = await Promise.allSettled(Array.from({length: 4}, () => outgoing.newStream(protocol, {signal: AbortSignal.timeout(1000)})));
      assert.equal(excess.filter(result => result.status === 'rejected').length, 4);
      for (const result of excess) if (result.status === 'rejected') {assert(result.reason instanceof Error); assert.equal(result.reason.name, 'TooManyOutboundProtocolStreamsError');}
      for (const stream of outbound) stream.abort(new Error('Synthetic outbound stream cancellation'));
      for (let attempt = 0; attempt < 100 && countOutbound() > 0; attempt++) await delay(5);
      assert.equal(countOutbound(), 0);
      const recovered = await outgoing.newStream(protocol, {signal: AbortSignal.timeout(1000)});
      recovered.abort(new Error('Recovered outbound capacity released'));
    } finally {for (const stream of outbound) stream.abort(new Error('Outbound fixture cleanup'));}
    for (let attempt = 0; attempt < 100 && (countInbound() > 0 || countOutbound() > 0); attempt++) await delay(5);
    assert.equal(countInbound(), 0); assert.equal(countOutbound(), 0);
    assert.equal(inboundPeak, 4); assert.equal(outboundPeak, 4);
    const bytes = randomBytes(400000), root = await unixfs(publisher).addBytes(bytes, {cidVersion: 1, rawLeaves: true, chunker: fixedSize({chunkSize: 262144})});
    const hash = createHash('sha256'); let size = 0;
    for await (const chunk of unixfs(reader).cat(root, {signal: AbortSignal.timeout(2000)})) {size += chunk.length; hash.update(chunk);}
    const digest = hash.digest('hex'); assert.equal(size, bytes.length); assert.equal(digest, createHash('sha256').update(bytes).digest('hex'));
    context.diagnostic(JSON.stringify({inboundPeak, outboundPeak, excessAttemptsPerDirection: 4, remainingPressure: 0, recoveredBothDirections: true, exactBytes: size, sha256: digest, cid: root.toString()}));
  } finally {if (interval) clearInterval(interval); await reader.stop(); await remote.stop(); await publisher.stop();}
});
