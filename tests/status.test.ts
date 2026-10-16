import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Effect } from 'effect';
import { deliveryStatus } from '../scripts/status.ts';

await test('delivery score rejects denominator drift and stale, duplicate or unknown verification', () => Effect.runPromise(Effect.sync(() => {
  const inventory: unknown = JSON.parse(readFileSync('docs/DELIVERY.json', 'utf8'));
  const current = 'a'.repeat(64);
  const baseline = deliveryStatus(inventory, {version: 1, observations: []}, current);
  assert.equal(baseline.gates.length, 20);
  assert.equal(baseline.verified, 0);
  const observation = {id: 'private-save', result: 'pass', fingerprint: current,
    rubricHash: baseline.rubricHash, verifiedAt: '2026-10-15T00:00:00Z', evidence: ['example.log']};
  assert.equal(deliveryStatus(inventory, {version: 1, observations: [observation]}, current).verified, 5);
  assert.equal(deliveryStatus(inventory, {version: 1, observations: [observation]}, 'b'.repeat(64)).verified, 0);
  assert.equal(deliveryStatus(inventory, {version: 1, observations: [{...observation, rubricHash: 'b'.repeat(64)}]}, current).verified, 0);
  assert.throws(() => deliveryStatus(inventory, {version: 1, observations: [observation, observation]}, current));
  assert.throws(() => deliveryStatus(inventory, {version: 1, observations: [{...observation, id: 'unknown'}]}, current));
  assert.throws(() => deliveryStatus({version: 1, baselineCommit: 'test', scope: 'test', gates: []}, {version: 1, observations: []}, current));
})));
