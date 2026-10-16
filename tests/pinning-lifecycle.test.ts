import {Effect, Schema} from 'effect';
import test from 'node:test';
import assert from 'node:assert/strict';
import {CID} from 'multiformats/cid';
import {sha256} from 'multiformats/hashes/sha2';
import {meshRoutes} from './mesh-fixture.ts';
import {PinningSettings} from '../src/platform/pinning.ts';
const cid = CID.createV1(0x55, await sha256.digest(new TextEncoder().encode('synthetic exact payload'))).toString();
const target = {blobHash: 'a'.repeat(64), cid};
const endpoint = 'https://pin.example.org/psa', token = 'synthetic-secret';
const Request = Schema.Struct({cid: Schema.String, origins: Schema.optionalKey(Schema.Array(Schema.String)), meta: Schema.Struct({emberpage_operation: Schema.String})});
function fixture() {
  const data: Record<string, unknown> = {}, calls: {url: string; init: RequestInit}[] = [];
  let state: 'queued' | 'pinning' | 'pinned' | 'failed' = 'queued';
  let mode = 'normal'; let operation = ''; let mismatched = false; let requestId = 'request-1';
  const entered = Promise.withResolvers<void>();
  const storage = {
    setAccessLevel: () => Promise.resolve(),
    get: (key: string) => Promise.resolve(key in data ? {[key]: data[key]} : {}),
    set: (items: Record<string, unknown>) => {Object.assign(data, items); return Promise.resolve();},
    remove: (key: string) => {delete data[key]; return Promise.resolve();}
  };
  const response = () => ({requestid: requestId, status: state, pin: {cid, meta: {emberpage_operation: mismatched ? crypto.randomUUID() : operation}}});
  const request: typeof fetch = async function(this: unknown, url, init = {}) {
    assert.equal(this, undefined, 'Native fetch callbacks must be invoked standalone, not with the owner as receiver');
    await Promise.resolve();
    const address = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
    calls.push({url: address, init}); entered.resolve();
    if (mode === 'hang') return await new Promise<Response>((_resolve, reject) => {init.signal?.throwIfAborted(); init.signal?.addEventListener('abort', () => reject(new Error(token)), {once: true});});
    if (init.method === 'POST') operation = Schema.decodeUnknownSync(Schema.fromJsonString(Request))(init.body).meta.emberpage_operation;
    if (mode === 'throw' || (mode === 'delete-lost' && init.method === 'DELETE')) throw new Error(token);
    if (mode === 'large') return new Response('x'.repeat(16385), {status: 200, headers: {'Content-Type': 'application/json'}});
    if (mode === 'html') return new Response('<html>unsafe</html>', {status: 200, headers: {'Content-Type': 'text/html'}});
    if (mode === 'redirect') return new Response(null, {status: 302, headers: {Location: 'https://other.example.org'}});
    if (mode === 'auth') return new Response(token, {status: 401});
    if (init.method === 'DELETE') return new Response(null, {status: 202});
    const body = address.includes('?') ? {count: 1, results: [response()]} : response();
    return new Response(JSON.stringify(body), {status: init.method === 'POST' ? 202 : 200, headers: {'Content-Type': 'application/json'}});
  };
  const settings = new PinningSettings(storage, request);
  return {settings, storage, calls, data, entered: entered.promise, requestId: (value: string) => {requestId = value;}, state: (value: typeof state) => {state = value;}, mode: (value: string) => {mode = value;},
    wrongOwner: () => {mismatched = true;}, reopen: () => new PinningSettings(storage, request)};
}
await test('explicit remote pin lifecycle preserves CID and distinguishes queued/pinning/provider-pinned/cancel/retry', async () => {
  const f = fixture();
  await Effect.runPromise(f.settings.saveEffect({endpoint, token}));
  assert.deepEqual(await Effect.runPromise(f.settings.requestEffect(target)), {state: 'none', endpoint: null});
  assert.equal(f.calls.length, 0);
  assert.equal((await Effect.runPromise(f.settings.requestEffect({...target, origins: meshRoutes()}, 'request'))).state, 'queued');
  assert.equal((await Effect.runPromise(f.reopen().requestEffect(target))).state, 'queued');
  const first = f.calls[0]; assert.ok(first);
  assert.deepEqual(Schema.decodeUnknownSync(Schema.fromJsonString(Request))(first.init.body).cid, cid);
  assert.deepEqual(Schema.decodeUnknownSync(Schema.fromJsonString(Request))(first.init.body).origins, meshRoutes());
  assert.equal(first.init.redirect, 'error'); assert.equal(first.init.credentials, 'omit'); assert.equal(first.init.referrerPolicy, 'no-referrer'); assert.equal(first.init.mode, 'cors');
  assert.ok(!JSON.stringify(f.data.emberpagePinningRequests).includes(token));
  f.state('pinning'); assert.equal((await Effect.runPromise(f.settings.requestEffect(target, 'refresh'))).state, 'pinning');
  f.state('pinned'); assert.equal((await Effect.runPromise(f.settings.requestEffect(target, 'refresh'))).state, 'pinned');
  assert.equal((await Effect.runPromise(f.settings.requestEffect(target, 'cancel'))).state, 'canceled');
  assert.equal(f.calls.at(-2)?.init.method, 'GET'); assert.equal(f.calls.at(-1)?.init.method, 'DELETE');
  f.state('queued'); assert.equal((await Effect.runPromise(f.settings.requestEffect(target, 'request'))).state, 'queued');
  assert.equal(f.calls.filter(call => call.init.method === 'POST').length, 2);
});
await test('ambiguous POST is durable, not repeated, and reconciles only this operation with all statuses', async () => {
  const f = fixture(); await Effect.runPromise(f.settings.saveEffect({endpoint, token})); f.mode('throw');
  await assert.rejects(Effect.runPromise(f.settings.requestEffect(target, 'request')), error => !String(error).includes(token));
  assert.equal((await Effect.runPromise(f.reopen().requestEffect(target, 'request'))).state, 'unknown');
  assert.equal(f.calls.length, 1);
  f.mode('normal'); assert.equal((await Effect.runPromise(f.reopen().requestEffect(target, 'refresh'))).state, 'queued');
  const url = new URL(f.calls.at(-1)?.url ?? assert.fail());
  assert.equal(url.searchParams.get('status'), 'queued,pinning,pinned,failed');
  assert.match(url.searchParams.get('meta') ?? '', /emberpage_operation/);
});
await test('changed service/account and malformed/oversized/auth responses never adopt or delete another pin', async () => {
  const f = fixture(); await Effect.runPromise(f.settings.saveEffect({endpoint, token}));
  await Effect.runPromise(f.settings.requestEffect(target, 'request'));
  f.wrongOwner(); await assert.rejects(Effect.runPromise(f.settings.requestEffect(target, 'cancel')));
  assert.equal(f.calls.some(call => call.init.method === 'DELETE'), false);
  await Effect.runPromise(f.settings.saveEffect({endpoint: 'https://different.example.org', token: 'other-token'}));
  const count = f.calls.length; await assert.rejects(Effect.runPromise(f.settings.requestEffect(target, 'refresh'))); assert.equal(f.calls.length, count);
  await Effect.runPromise(f.settings.saveEffect({endpoint, token}));
  for (const mode of ['large', 'auth', 'throw', 'html', 'redirect']) {
    f.mode(mode); await assert.rejects(Effect.runPromise(f.settings.requestEffect(target, 'refresh')), error => !String(error).includes(token));
  }
});

await test('lost DELETE replies persist unknown and changed valid CID representation does not strand cancel ownership', async () => {
  const f = fixture(); await Effect.runPromise(f.settings.saveEffect({endpoint, token}));
  f.state('pinned'); await Effect.runPromise(f.settings.requestEffect(target, 'request'));
  const changed = {...target, cid: CID.createV1(0x70, await sha256.digest(new Uint8Array([1, 2]))).toString()};
  assert.equal((await Effect.runPromise(f.settings.requestEffect(changed, 'request'))).state, 'pinned');
  assert.equal(f.calls.filter(call => call.init.method === 'POST').length, 1);
  f.mode('delete-lost'); await assert.rejects(Effect.runPromise(f.settings.requestEffect(changed, 'cancel')));
  assert.equal((await Effect.runPromise(f.reopen().requestEffect(changed))).state, 'unknown');
  f.mode('normal'); assert.equal((await Effect.runPromise(f.reopen().requestEffect(changed, 'cancel'))).state, 'canceled');
});

await test('only explicit confirmed local forget releases an ambiguous request without touching the provider', async () => {
  const f = fixture(); await Effect.runPromise(f.settings.saveEffect({endpoint, token})); f.mode('throw');
  await assert.rejects(Effect.runPromise(f.settings.requestEffect(target, 'request')));
  const count = f.calls.length;
  assert.equal((await Effect.runPromise(f.settings.requestEffect(target, 'forget'))).state, 'none');
  assert.equal(f.calls.length, count);
  f.mode('normal'); assert.equal((await Effect.runPromise(f.settings.requestEffect(target, 'request'))).state, 'queued');
  const afterRetry = f.calls.length;
  assert.equal((await Effect.runPromise(f.settings.requestEffect(target, 'forget'))).state, 'none');
  assert.equal(f.calls.length, afterRetry);
});

await test('opaque safe request IDs stay path encoded while dot segments are rejected', async () => {
  const f = fixture(); await Effect.runPromise(f.settings.saveEffect({endpoint, token}));
  f.requestId('opaque:id.v1/child'); await Effect.runPromise(f.settings.requestEffect(target, 'request'));
  await Effect.runPromise(f.settings.requestEffect(target, 'refresh'));
  assert.ok(f.calls.at(-1)?.url.endsWith('/pins/opaque%3Aid.v1%2Fchild'));
  const bad = fixture(); await Effect.runPromise(bad.settings.saveEffect({endpoint, token}));
  bad.requestId('..'); await assert.rejects(Effect.runPromise(bad.settings.requestEffect(target, 'request')));
  assert.equal((await Effect.runPromise(bad.settings.requestEffect(target))).state, 'unknown');
});
await test('interrupted HTTP releases its one owner but never erases ambiguous intent or switches credentials', async () => {
  const f = fixture(); await Effect.runPromise(f.settings.saveEffect({endpoint, token})); f.mode('hang');
  const abort = new AbortController();
  const pending = Effect.runPromise(f.settings.requestEffect(target, 'request'), {signal: abort.signal});
  const rejected = assert.rejects(pending);
  await f.entered;
  await assert.rejects(Effect.runPromise(f.settings.saveEffect({endpoint: 'https://other.example.org', token: 'other'})));
  abort.abort(); await rejected;
  assert.equal((await Effect.runPromise(f.settings.requestEffect(target))).state, 'unknown');
  assert.equal((await Effect.runPromise(f.settings.readEffect())).endpoint, endpoint);
  await Effect.runPromise(f.settings.removeEffect());
});
await test('provider request timeout leaves durable unknown instead of a duplicate or false failure', {timeout: 15000}, async () => {
  const f = fixture(); await Effect.runPromise(f.settings.saveEffect({endpoint, token})); f.mode('hang');
  const alive = setTimeout(() => {}, 12000);
  try {await assert.rejects(Effect.runPromise(f.settings.requestEffect(target, 'request')));}
  finally {clearTimeout(alive);}
  assert.equal((await Effect.runPromise(f.reopen().requestEffect(target))).state, 'unknown');
  assert.equal(f.calls.length, 1);
});

await test('confirmed cancel then endpoint change admits only a new explicit request with new credentials and UUID', async () => {
  const f = fixture(); await Effect.runPromise(f.settings.saveEffect({endpoint, token}));
  await Effect.runPromise(f.settings.requestEffect(target, 'request'));
  const firstPost = f.calls[0]; assert.ok(firstPost);
  const firstOperation = Schema.decodeUnknownSync(Schema.fromJsonString(Request))(firstPost.init.body).meta.emberpage_operation;
  await Effect.runPromise(f.settings.requestEffect(target, 'cancel'));
  await Effect.runPromise(f.settings.saveEffect({endpoint: 'https://different.example.org', token: 'new-account-token'}));
  assert.equal((await Effect.runPromise(f.settings.requestEffect(target, 'request'))).state, 'queued');
  const last = f.calls.at(-1); assert.ok(last); assert.ok(last.url.startsWith('https://different.example.org/pins'));
  assert.equal(new Headers(last.init.headers).get('authorization'), 'Bearer new-account-token');
  assert.notEqual(Schema.decodeUnknownSync(Schema.fromJsonString(Request))(last.init.body).meta.emberpage_operation, firstOperation);
});
await test('full unreachable request history can be explicitly forgotten without HTTP, credentials or article changes', async () => {
  const f = fixture(); await Effect.runPromise(f.settings.saveEffect({endpoint, token}));
  f.data.articles = ['untouched synthetic private article'];
  f.data.emberpagePinningRequests = Array.from({length: 100}, (_, index) => ({blobHash: index.toString(16).padStart(64, '0'), cid, endpoint, operation: crypto.randomUUID(), state: 'unknown'}));
  const next = {blobHash: 'f'.repeat(64), cid};
  await assert.rejects(Effect.runPromise(f.settings.requestEffect(next, 'request')));
  assert.equal(f.calls.length, 0);
  const config = structuredClone(f.data.emberpagePinningConfiguration);
  await Effect.runPromise(f.settings.forgetRequestsEffect());
  assert.equal(f.calls.length, 0); assert.equal(f.data.emberpagePinningRequests, undefined);
  assert.deepEqual(f.data.emberpagePinningConfiguration, config); assert.deepEqual(f.data.articles, ['untouched synthetic private article']);
  assert.equal((await Effect.runPromise(f.settings.requestEffect(next, 'request'))).state, 'queued');
});
await test('history reset serializes with provider requests and reports actual removal failure', async () => {
  const f = fixture(); await Effect.runPromise(f.settings.saveEffect({endpoint, token})); f.mode('hang');
  const abort = new AbortController();
  const pending = Effect.runPromise(f.settings.requestEffect(target, 'request'), {signal: abort.signal});
  const rejected = assert.rejects(pending); await f.entered;
  await assert.rejects(Effect.runPromise(f.settings.forgetRequestsEffect()));
  abort.abort(); await rejected;
  const broken = new PinningSettings({...f.storage, remove: () => Promise.reject(new Error(token))}, fetch);
  await assert.rejects(Effect.runPromise(broken.forgetRequestsEffect()), error => !String(error).includes(token));
  assert.ok(f.data.emberpagePinningRequests);
});
