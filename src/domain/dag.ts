import { Schema } from 'effect';
import { decode } from '@ipld/dag-pb';
import { exporter } from 'ipfs-unixfs-exporter';
import { CID } from 'multiformats/cid';
import { sha256 } from 'multiformats/hashes/sha2';
import { MAX_ARTICLE_BYTES } from './article.ts';
import { isSnapshotCid, MAX_IPFS_DAG_OVERHEAD } from './cid.ts';
import type { SnapshotBlock } from './types.ts';

// Even empty SHA-256 blocks require a 32-byte digest in the bounded representation.
const MAX_SNAPSHOT_BLOCKS = Math.floor((MAX_ARTICLE_BYTES + MAX_IPFS_DAG_OVERHEAD) / 32);
export const SnapshotDag = Schema.Array(Schema.Struct({cid: Schema.String.check(Schema.isMaxLength(256)), bytes: Schema.Uint8Array}))
  .check(Schema.isMaxLength(MAX_SNAPSHOT_BLOCKS));
export const SnapshotDagWire = Schema.Array(Schema.Struct({cid: Schema.String.check(Schema.isMaxLength(256)),
  data: Schema.String.check(Schema.isMaxLength(Math.ceil((MAX_ARTICLE_BYTES + MAX_IPFS_DAG_OVERHEAD) / 3) * 4))}))
  .check(Schema.isMaxLength(MAX_SNAPSHOT_BLOCKS));

/** Payload and representation metadata are charged once per stored unique block. */
export function snapshotDagBytes(dag: readonly SnapshotBlock[]) {
  const metadata = new TextEncoder().encode(JSON.stringify({dag: dag.map(block => ({cid: block.cid, bytes: null}))})).byteLength;
  return metadata + dag.reduce((size, block) => size + block.bytes.byteLength, 0);
}
export function encodeSnapshotDag(dag: readonly SnapshotBlock[]) {
  return dag.map(block => ({cid: block.cid, data: btoa(Array.from(block.bytes, byte => String.fromCharCode(byte)).join(''))}));
}
export function decodeSnapshotDag(input: unknown): SnapshotBlock[] {
  const wire = Schema.decodeUnknownSync(SnapshotDagWire)(input);
  let encoded = 0;
  return wire.map(block => {
    encoded += block.data.length + block.cid.length + 24;
    if (encoded > (MAX_ARTICLE_BYTES + MAX_IPFS_DAG_OVERHEAD) * 4)
      throw new Error('The snapshot graph exceeds its IPC limit.');
    const text = atob(block.data);
    const bytes = Uint8Array.from(text, character => character.charCodeAt(0));
    if (btoa(text) !== block.data) throw new Error('Invalid snapshot graph encoding.');
    return {cid: block.cid, bytes};
  });
}

/** Validate a complete local graph without fetching, announcing or starting a node. */
export async function validateSnapshotDag(root: string, input: unknown, file: Uint8Array, signal: AbortSignal = new AbortController().signal) {
    if (!isSnapshotCid(root) || file.length < 1 || file.length > MAX_ARTICLE_BYTES) throw new Error('Invalid snapshot graph root.');
    const dag = Schema.decodeUnknownSync(SnapshotDag)(input);
    const blocks = new Map<string, SnapshotBlock>();
    let total = 0;
    for (const block of dag) {
      signal.throwIfAborted();
      total += block.bytes.length;
      if (total > file.length + MAX_IPFS_DAG_OVERHEAD) throw new Error('The snapshot graph exceeds its storage limit.');
      const cid = CID.parse(block.cid);
      if (![0, 1].includes(cid.version) || ![0x55, 0x70].includes(cid.code) || cid.multihash.code !== 0x12 || cid.multihash.size !== 32)
        throw new Error('Invalid snapshot block address.');
      const digest = await sha256.digest(block.bytes);
      signal.throwIfAborted();
      if (!digest.bytes.every((byte, index) => byte === cid.multihash.bytes[index])) throw new Error('The snapshot block hash does not match.');
      const key = cid.toV1().toString();
      if (blocks.has(key)) throw new Error('Duplicate snapshot block.');
      blocks.set(key, {cid: block.cid, bytes: block.bytes});
    }
    const get = async function*(cid: CID, options?: {signal?: AbortSignal}) {
      signal.throwIfAborted(); options?.signal?.throwIfAborted();
      const block = cid.multihash.code === 0 && cid.multihash.size <= 128 ? {bytes: cid.multihash.digest} : blocks.get(cid.toV1().toString());
      if (!block) throw new Error('The snapshot graph is incomplete.');
      yield await Promise.resolve(block.bytes);
    };
    const visited = new Set<string>();
    const carried = new Set<string>();
    const active = new Set<string>();
    const stack = [{cid: CID.parse(root), exit: false}];
    while (stack.length) {
      signal.throwIfAborted();
      const item = stack.pop();
      if (!item) break;
      const key = item.cid.toV1().toString();
      if (item.exit) {active.delete(key); visited.add(key); continue;}
      if (active.has(key)) throw new Error('Cyclic snapshot graph.');
      if (visited.has(key)) continue;
      if (![0x55, 0x70].includes(item.cid.code)) throw new Error('Invalid snapshot child codec.');
      const embedded = item.cid.multihash.code === 0 && item.cid.multihash.size <= 128;
      const block = embedded ? {cid: item.cid.toString(), bytes: item.cid.multihash.digest} : blocks.get(key);
      if (!block) throw new Error('The snapshot graph is incomplete.');
      if (!embedded) carried.add(key);
      active.add(key); stack.push({...item, exit: true});
      if (item.cid.code === 0x70) {
        const node = decode(block.bytes);
        const entry = await exporter(item.cid, {get}, {signal, offline: true});
        if (entry.type !== 'file' || !['raw', 'file'].includes(entry.unixfs.type)) throw new Error('The snapshot graph contains a non-file node.');
        if (node.Links.length > MAX_SNAPSHOT_BLOCKS || stack.length + node.Links.length > MAX_SNAPSHOT_BLOCKS * 2)
          throw new Error('The snapshot graph has too many links.');
        for (const link of node.Links) stack.push({cid: link.Hash, exit: false});
      }
    }
    if (carried.size !== blocks.size) throw new Error('The snapshot graph contains unrelated blocks.');
    const entry = await exporter(root, {get}, {signal, offline: true});
    if (entry.type !== 'file' && entry.type !== 'raw') throw new Error('The snapshot graph is not a file.');
    let offset = 0;
    for await (const bytes of entry.content({signal, offline: true, blockReadConcurrency: 1})) {
      signal.throwIfAborted();
      if (offset + bytes.length > file.length || !bytes.every((byte, index) => byte === file[offset + index]))
        throw new Error('The snapshot graph does not match the article file.');
      offset += bytes.length;
    }
    if (offset !== file.length) throw new Error('The snapshot graph does not match the article file.');
    return dag.map(block => ({cid: block.cid, bytes: block.bytes.slice()}));
}
