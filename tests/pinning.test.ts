import {Effect, Schema} from 'effect';
import test from 'node:test';
import assert from 'node:assert/strict';
import {PinningEndpoint} from '../src/domain/pinning.ts';
import {PinningSettings} from '../src/platform/pinning.ts';

const token = 'synthetic-fixture-token-not-a-credential';
function fixture() {
  let raw: Record<string, unknown> = {};
  let refuse = false, refuseRemove = false;
  const trace: string[] = [];
  const storage = {
    get: (_keys: string | string[] | Record<string, unknown> | null) => {trace.push('get'); return Promise.resolve(raw);},
    set: (value: Record<string, unknown>) => {trace.push('set'); raw = {...raw, ...value}; return Promise.resolve();},
    remove: (key: string | string[]) => {trace.push('remove'); if (refuseRemove) return Promise.reject(new Error(token)); for (const name of typeof key === 'string' ? [key] : key) delete raw[name]; return Promise.resolve();},
    setAccessLevel: ({accessLevel}: {accessLevel: string}) => {
      trace.push(accessLevel); return refuse ? Promise.reject(new Error(token)) : Promise.resolve();
    }
  };
  return {settings: new PinningSettings(storage), storage, trace, refuse: () => {refuse = true;},
    refuseRemove: () => {refuseRemove = true;}, corrupt: () => {raw = {emberpagePinningConfiguration: {endpoint: 'invalid', token}};}};
}
await test('pinning configuration stays absent by default and never returns a saved secret', async () => {
  const f = fixture();
  assert.deepEqual(await Effect.runPromise(f.settings.readEffect()), {endpoint: null, configured: false});
  const result = await Effect.runPromise(f.settings.saveEffect({endpoint: 'https://PIN.example.org:443/psa/', token}));
  assert.deepEqual(result, {endpoint: 'https://pin.example.org/psa', configured: true});
  assert.ok(!JSON.stringify(result).includes(token));
  assert.deepEqual(await Effect.runPromise(new PinningSettings(f.storage).readEffect()), result);
  assert.deepEqual(f.trace, ['TRUSTED_CONTEXTS', 'get', 'TRUSTED_CONTEXTS', 'set', 'TRUSTED_CONTEXTS', 'get']);
  await assert.rejects(Effect.runPromise(f.settings.saveEffect({endpoint: 'https://other.example.org/psa', token: ''})));
  await assert.rejects(Effect.runPromise(f.settings.saveEffect({endpoint: 'https://pin.example.org/' + 'é'.repeat(500), token})), /Pinning settings/);
  assert.deepEqual(await Effect.runPromise(f.settings.readEffect()), result);
  assert.deepEqual(await Effect.runPromise(f.settings.removeEffect()), {endpoint: null, configured: false});
  assert.deepEqual(await Effect.runPromise(f.settings.readEffect()), {endpoint: null, configured: false});
});
await test('pinning endpoints exclude credentials, local/IP targets, query/fragment and unbounded input', () => {
  for (const endpoint of ['http://pin.example.org', 'https://u:secret@pin.example.org', 'https://127.0.0.1',
    'https://2130706433', 'https://[::1]', 'https://192.168.1.1', 'https://localhost', 'https://printer.local',
    'https://host.internal', 'https://host.invalid', 'https://pin.example.org?token=secret', 'https://pin.example.org/#secret',
    'https://pin.example.org/\\evil', `https://pin.example.org/${'a'.repeat(2048)}`])
    assert.equal(Schema.is(PinningEndpoint)(endpoint), false, endpoint);
  assert.equal(Schema.is(PinningEndpoint)('https://pin.example.org/api/v1'), true);
});
await test('credential restriction and corrupt storage failures are redacted and fail closed', async () => {
  const f = fixture();
  await Effect.runPromise(f.settings.saveEffect({endpoint: 'https://pin.example.org', token}));
  f.trace.length = 0; f.refuse();
  for (const operation of [f.settings.readEffect(), f.settings.saveEffect({endpoint: 'https://pin.example.org', token})])
    await assert.rejects(Effect.runPromise(operation), error => {
      assert.ok(error instanceof Error); assert.ok(!String(error).includes(token)); assert.ok(!JSON.stringify(error).includes(token)); return true;
    });
  assert.deepEqual(f.trace, ['TRUSTED_CONTEXTS', 'TRUSTED_CONTEXTS']);
  assert.deepEqual(await Effect.runPromise(f.settings.removeEffect()), {endpoint: null, configured: false});
  assert.deepEqual(await f.storage.get('emberpagePinningConfiguration'), {});
  f.refuseRemove();
  await assert.rejects(Effect.runPromise(f.settings.removeEffect()), error => !String(error).includes(token));
  const damaged = fixture(); damaged.corrupt();
  await assert.rejects(Effect.runPromise(damaged.settings.readEffect()), error => !String(error).includes(token));
  await Effect.runPromise(damaged.settings.removeEffect());
});
