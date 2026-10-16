import test from 'node:test';
import assert from 'node:assert/strict';
import {Effect} from 'effect';
import {createHeliaLight} from 'helia';
import {withLibp2pLight} from '@helia/libp2p';
import {MemoryBlockstore} from 'blockstore-core';
import {MemoryDatastore} from 'datastore-core';
import {webSockets} from '@libp2p/websockets';
import {circuitRelayServer, circuitRelayTransport, RELAY_V2_HOP_CODEC} from '@libp2p/circuit-relay-v2';
import {noise} from '@libp2p/noise';
import {yamux} from '@libp2p/yamux';
import {identify} from '@libp2p/identify';
import {createIpfsConnectionGater} from '../src/transport/ipfs.ts';

const delay = (milliseconds: number) => Effect.runPromise(Effect.sleep(milliseconds));
const base = () => createHeliaLight({blockstore: new MemoryBlockstore(), datastore: new MemoryDatastore(), routers: []});
const candidate = () => withLibp2pLight(base(), {
  addresses: {listen: ['/ip4/127.0.0.1/tcp/0/ws']}, peerDiscovery: [], transports: [webSockets()],
  connectionEncrypters: [noise()], streamMuxers: [yamux()], services: {identify: identify()}
});
type Metrics = ReturnType<NonNullable<Parameters<typeof withLibp2pLight>[1]['metrics']>>;

await test('native reservation churn admits twelve total jobs, then cancellation clears work and a legitimate relay recovers', {timeout: 15000}, async () => {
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
    },
    trackMultiaddrConnection() {}, trackProtocolStream() {}, traceFunction: <F>(_name: string, fn: F) => fn, createTrace() {}
  };
  const queue = () => calculators.get('libp2p_relay_reservation_queue')?.() ?? assert.fail('Native reservation metrics missing');
  const publisher = withLibp2pLight(base(), {
    addresses: {listen: ['/p2p-circuit']}, peerDiscovery: [], metrics: () => metrics,
    // Only the loopback address predicate differs from the production admission owner.
    connectionGater: {...createIpfsConnectionGater(true), denyDialMultiaddr: () => false},
    connectionManager: {maxConnections: 12, maxParallelDials: 2, maxDialQueueLength: 12},
    transports: [webSockets(), circuitRelayTransport({maxReservationQueueLength: 12, maxInboundStopStreams: 4, maxOutboundStopStreams: 4})],
    connectionEncrypters: [noise()], streamMuxers: [yamux()], services: {identify: identify()}
  });
  const peers = Array.from({length: 16}, candidate);
  const relay = withLibp2pLight(base(), {
    addresses: {listen: ['/ip4/127.0.0.1/tcp/0/ws']}, peerDiscovery: [], transports: [webSockets()],
    connectionEncrypters: [noise()], streamMuxers: [yamux()], services: {identify: identify(), relay: circuitRelayServer()}
  });
  let peak = 0, establishedPeak = 0, interval: ReturnType<typeof setInterval> | undefined;
  try {
    for (const peer of peers) {
      await peer.start();
      // Real native HOP streams stay pending until the node closes; no reservation-store internals.
      await peer.libp2p.handle(RELAY_V2_HOP_CODEC, async () => {}, {maxInboundStreams: 16});
    }
    await publisher.start();
    interval = setInterval(() => {peak = Math.max(peak, queue().size ?? 0); establishedPeak = Math.max(establishedPeak, publisher.libp2p.getConnections().length);}, 1);
    const wave = (nodes: typeof peers) => Promise.allSettled(nodes.map(peer => publisher.libp2p.dial(peer.libp2p.getMultiaddrs()[0] ?? assert.fail(), {signal: AbortSignal.timeout(3000)})));
    await wave(peers.slice(0, 8));
    for (let attempt = 0; attempt < 200 && queue().size !== 8; attempt++) await delay(5);
    assert.deepEqual(queue(), {size: 8, running: 1, queued: 7});
    const active = peers.find(peer => peer.libp2p.getConnections().some(connection => connection.streams.some(stream => stream.protocol === RELAY_V2_HOP_CODEC && stream.status === 'open'))) ?? assert.fail('No held native HOP');
    for (const peer of peers.slice(0, 8)) if (peer !== active)
      for (const connection of peer.libp2p.getConnections()) await connection.close({signal: AbortSignal.timeout(1000)});
    await delay(30); assert.equal(queue().size, 8, 'Waiting jobs survive disconnected candidates');
    await wave(peers.slice(8)); await delay(50);
    assert.deepEqual(queue(), {size: 12, running: 1, queued: 11});
    assert.equal(peak, 12); assert.ok(establishedPeak <= 8);
    clearInterval(interval); interval = undefined;
    await publisher.stop(); assert.deepEqual(queue(), {size: 0, running: 0, queued: 0});
    assert(!publisher.libp2p.getMultiaddrs().some(address => address.toString().includes('/p2p-circuit/')));
    // Remove adversarial fixture peer hints before restarting the same owner with a legitimate relay.
    for (const peer of peers) {await peer.stop(); await publisher.libp2p.peerStore.delete(peer.libp2p.peerId);}
    await relay.start(); await publisher.start();
    await publisher.libp2p.dial(relay.libp2p.getMultiaddrs()[0] ?? assert.fail(), {signal: AbortSignal.timeout(3000)});
    for (let attempt = 0; attempt < 200 && !publisher.libp2p.getMultiaddrs().some(address => address.toString().includes('/p2p-circuit/')); attempt++) await delay(10);
    assert(publisher.libp2p.getMultiaddrs().some(address => address.toString().includes('/p2p-circuit/')));
    assert.equal(relay.libp2p.services.relay.reservations.size, 1);
  } finally {
    if (interval) clearInterval(interval);
    await publisher.stop(); await relay.stop(); for (const peer of peers) await peer.stop();
  }
});
