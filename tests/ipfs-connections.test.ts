import test from 'node:test';
import assert from 'node:assert/strict';
import {Effect} from 'effect';
import {createHash, randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {WebSocketServer} from 'ws';
import {multiaddr} from '@multiformats/multiaddr';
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
import {PUBLIC_BOOTSTRAP_ROUTES} from '../src/domain/routes.ts';

const delay = (milliseconds: number) => Effect.runPromise(Effect.sleep(milliseconds));
const native = (contributing = false, failFirstMuxer = false) => {
  let failMuxer = failFirstMuxer;
  return withBitswap(withLibp2pLight(createHeliaLight({
  blockstore: new MemoryBlockstore(), datastore: new MemoryDatastore(), routers: []
}), {
  addresses: {listen: ['/ip4/127.0.0.1/tcp/0/ws']}, peerDiscovery: [],
  // Only the fixture address predicate differs. Native upgraded admission is the production owner.
  connectionGater: {...createIpfsConnectionGater(contributing), denyDialMultiaddr: () => false},
  connectionManager: {maxConnections: contributing ? 12 : 4, maxParallelDials: 2, maxDialQueueLength: 12,
    inboundConnectionThreshold: 1000}, // Same-IP fixtures must not hide admission races behind host rate limits.
  transports: [webSockets()], connectionEncrypters: [noise()],
  streamMuxers: [() => {
    const actual = yamux()();
    return {protocol: actual.protocol, createStreamMuxer: (...args: Parameters<typeof actual.createStreamMuxer>) => {
      if (failMuxer) {failMuxer = false; throw new Error('Synthetic muxer construction failure');}
      return actual.createStreamMuxer(...args);
    }};
  }], services: {identify: identify()}
}), {maxInboundStreams: 4, maxOutboundStreams: 4, maxWantlistSize: 64, maxIncomingMessageSize: 512 * 1024,
  maxOutgoingMessageSize: 512 * 1024, sendBlocksMaxQueueLength: 4, messageSendConcurrency: 2, sendBlocksTimeout: 10000});
};
type Native = ReturnType<typeof native>;
const address = (node: Native) => node.libp2p.getMultiaddrs()[0] ?? assert.fail('Native listener missing');
const stop = (nodes: Native[]) => Promise.all(nodes.map(node => node.stop()));

await test('native concurrent admission holds contributor12/outbound8 and reader4 while a complete file transfers', {timeout: 20000}, async () => {
  const publisher = native(true), peers = Array.from({length: 22}, () => native());
  let peak = 0, outboundPeak = 0, activeDialPeak = 0, queuePeak = 0;
  const observe = () => {
    const connections = publisher.libp2p.getConnections(), queue = publisher.libp2p.getDialQueue();
    peak = Math.max(peak, connections.length); outboundPeak = Math.max(outboundPeak, connections.filter(c => c.direction === 'outbound').length);
    activeDialPeak = Math.max(activeDialPeak, queue.filter(q => q.status === 'active').length); queuePeak = Math.max(queuePeak, queue.length);
  };
  let interval: ReturnType<typeof setInterval> | undefined;
  try {
    await publisher.start(); await Promise.all(peers.map(peer => peer.start()));
    publisher.libp2p.addEventListener('connection:open', observe); interval = setInterval(observe, 1);
    const outcomes = await Promise.allSettled(peers.slice(0, 14).map(peer => publisher.libp2p.dial(address(peer))));
    assert.equal(outcomes.filter(row => row.status === 'fulfilled').length, 8);
    assert.ok(outcomes.some(row => row.status === 'rejected' && /capacity|gater|queue is full/i.test(String(row.reason))));
    const reader = peers[14] ?? assert.fail(); await reader.libp2p.dial(address(publisher));
    const source = randomBytes(1024 * 1024), root = await unixfs(publisher).addBytes(source, {cidVersion: 1, rawLeaves: true, chunker: fixedSize({chunkSize: 262144})});
    const pressure = Promise.allSettled(peers.slice(15).map(peer => peer.libp2p.dial(address(publisher))));
    const hash = createHash('sha256'); let size = 0;
    for await (const bytes of unixfs(reader).cat(root, {signal: AbortSignal.timeout(10000)})) {hash.update(bytes); size += bytes.length;}
    assert.equal(size, source.length); assert.equal(hash.digest('hex'), createHash('sha256').update(source).digest('hex'));
    await pressure; observe();
    assert.equal(publisher.libp2p.getConnections().length, 12); assert.equal(peak, 12); assert.equal(outboundPeak, 8);
    assert.ok(activeDialPeak <= 2); assert.ok(queuePeak <= 12);
    let readerPeak = reader.libp2p.getConnections().length;
    reader.libp2p.addEventListener('connection:open', () => {readerPeak = Math.max(readerPeak, reader.libp2p.getConnections().length);});
    const readerPressure = await Promise.allSettled(peers.slice(0, 8).map(peer => peer.libp2p.dial(address(reader))));
    const remotelyOpen = () => readerPressure.filter(row => row.status === 'fulfilled' && row.value.status === 'open').length;
    for (let attempt = 0; remotelyOpen() > 3 && attempt < 100; attempt++) await delay(10);
    assert.equal(remotelyOpen(), 3, 'Every refused remote handle closes; only three inbound reader slots remain');
    assert.equal(readerPeak, 4); assert.equal(reader.libp2p.getConnections().length, 4);
  } finally {if (interval) clearInterval(interval); await stop([...peers, publisher]);}
});

await test('native close and abort release admission capacity without restarting the owner', {timeout: 15000}, async () => {
  const publisher = native(true), peers = Array.from({length: 10}, () => native());
  try {
    await publisher.start(); await Promise.all(peers.map(peer => peer.start()));
    await Promise.all(peers.slice(0, 8).map(peer => publisher.libp2p.dial(address(peer))));
    await assert.rejects(publisher.libp2p.dial(address(peers[8] ?? assert.fail())));
    await publisher.libp2p.getConnections()[0]?.close(); await delay(20);
    await publisher.libp2p.dial(address(peers[8] ?? assert.fail()));
    assert.equal(publisher.libp2p.getConnections().length, 8);
    for (const connection of publisher.libp2p.getConnections()) connection.abort(new Error('Synthetic session interruption'));
    await delay(20);
    await Promise.all(peers.slice(0, 8).map(peer => publisher.libp2p.dial(address(peer))));
    assert.equal(publisher.libp2p.getConnections().length, 8);
  } finally {await stop([...peers, publisher]);}
});

await test('native failed security, failed muxer and canceled dial queue do not strand upgraded admission slots', {timeout: 20000}, async () => {
  const publisher = native(true, true), broken = native(), peers = Array.from({length: 8}, () => native());
  const server = new WebSocketServer({host: '127.0.0.1', port: 0});
  await once(server, 'listening'); const listener = server.address(); assert.ok(listener && typeof listener !== 'string');
  let malformed = true;
  server.on('connection', socket => {if (malformed) socket.send(new Uint8Array([4, 98, 97, 100, 10]));});
  const endpoint = `/ip4/127.0.0.1/tcp/${listener.port}/ws`;
  try {
    await publisher.start(); await broken.start(); await Promise.all(peers.map(peer => peer.start()));
    await assert.rejects(publisher.libp2p.dial(multiaddr(endpoint), {signal: AbortSignal.timeout(1000)}), /encrypt|handshake|protocol|timeout/i);
    await assert.rejects(publisher.libp2p.dial(address(broken), {signal: AbortSignal.timeout(1000)}));
    malformed = false;
    const abort = new AbortController();
    const pending = Promise.allSettled(peers.map(peer => publisher.libp2p.dial(multiaddr(`${endpoint}/p2p/${peer.libp2p.peerId.toString()}`), {signal: abort.signal})));
    await delay(50); assert.equal(publisher.libp2p.getDialQueue().filter(row => row.status === 'active').length, 2);
    assert.ok(publisher.libp2p.getDialQueue().some(row => row.status === 'queued'));
    abort.abort(); await pending; await delay(20); assert.equal(publisher.libp2p.getDialQueue().length, 0);
    await Promise.all(peers.map(peer => publisher.libp2p.dial(address(peer))));
    assert.equal(publisher.libp2p.getConnections().length, 8);
  } finally {
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await stop([...peers, broken, publisher]);
  }
});

await test('production connection owner retains the public address restriction', async () => {
  const policy = createIpfsConnectionGater(true);
  assert.equal(await policy.denyDialMultiaddr?.(multiaddr('/ip4/127.0.0.1/tcp/1234/ws')), true);
  assert.equal(await policy.denyDialMultiaddr?.(multiaddr(PUBLIC_BOOTSTRAP_ROUTES[0])), false);
});
