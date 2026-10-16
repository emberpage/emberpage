import {Effect, Schema} from 'effect';
import {PinningConfiguration, PinningEndpoint, RemotePinState, type RemotePinStatus, type PinningStatus} from '../domain/pinning.ts';

import {SnapshotRoutes} from '../domain/routes.ts';
import {isSnapshotCid} from '../domain/cid.ts';
const KEY = 'emberpagePinningConfiguration';
class PinningSettingsError extends Schema.TaggedError<PinningSettingsError>()('PinningSettingsError', {message: Schema.String}) {}
const failure = () => new PinningSettingsError({message: 'Pinning settings could not be saved or loaded. Check the endpoint and enter a fresh token, or remove the saved settings.'});
const io = <A>(operation: () => Promise<A>) => Effect.tryPromise({try: operation, catch: failure});
type SettingsStorage = {
  get: (key: string) => Promise<unknown>; set: (value: Record<string, unknown>) => Promise<void>;
  remove: (key: string) => Promise<void>;
  setAccessLevel: (options: {accessLevel: 'TRUSTED_CONTEXTS'}) => Promise<void>;
};
const Stored = Schema.Struct({[KEY]: Schema.optionalKey(PinningConfiguration)});

const REQUESTS = 'emberpagePinningRequests';
const Hash = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const Cid = Schema.String.check(Schema.makeFilter(isSnapshotCid));
const Target = Schema.Struct({blobHash: Hash, cid: Cid, origins: Schema.optionalKey(SnapshotRoutes)});
const RequestId = Schema.String.check(Schema.isPattern(/^[!-~]{1,256}$/), Schema.makeFilter(value => value !== '.' && value !== '..'));
const Operation = Schema.String.check(Schema.isPattern(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/));
const Request = Schema.Struct({blobHash: Hash, cid: Cid, endpoint: PinningEndpoint, operation: Operation,
  requestId: Schema.optionalKey(RequestId), state: RemotePinState});
const StoredRequests = Schema.Struct({[REQUESTS]: Schema.optionalKey(Schema.Array(Request).check(Schema.isMaxLength(100),
  Schema.makeFilter(rows => new Set(rows.map(row => row.blobHash)).size === rows.length)))});
const ProviderPin = Schema.Struct({requestid: RequestId, status: Schema.Literals(['queued', 'pinning', 'pinned', 'failed']),
  pin: Schema.Struct({cid: Cid, meta: Schema.optionalKey(Schema.Struct({emberpage_operation: Operation}))})});
const ProviderResults = Schema.Struct({count: Schema.Int.check(Schema.isBetween({minimum: 0, maximum: 1000000})),
  results: Schema.Array(ProviderPin).check(Schema.isMaxLength(10))});

/** Owns local credentials and explicit, bounded provider requests; secrets never leave read replies. */
export class PinningSettings {
  readonly #storage: SettingsStorage;
  readonly #fetch: typeof fetch;
  #busy = false;
  constructor(storage: SettingsStorage = chrome.storage.local, request: typeof fetch = fetch) {this.#storage = storage; this.#fetch = (input, init) => request(input, init);}
  readonly #exclusive = <A>(operation: Effect.Effect<A, PinningSettingsError>) => Effect.acquireUseRelease(
    Effect.suspend(() => this.#busy ? Effect.fail(failure()) : Effect.sync(() => {this.#busy = true;})),
    () => operation, () => Effect.sync(() => {this.#busy = false;}));
  readonly readEffect = Effect.fn('PinningSettings.read')(function*(this: PinningSettings): Effect.fn.Return<PinningStatus, PinningSettingsError> {
    yield* io(() => this.#storage.setAccessLevel({accessLevel: 'TRUSTED_CONTEXTS'}));
    const raw: unknown = yield* io(() => this.#storage.get(KEY));
    const stored = yield* Schema.decodeUnknownEffect(Stored, {onExcessProperty: 'error'})(raw).pipe(Effect.mapError(failure));
    const config = stored[KEY];
    if (!config) return {endpoint: null, configured: false};
    const endpoint = yield* Schema.decodeUnknownEffect(PinningEndpoint)(new URL(config.endpoint).href.replace(/\/+$/, ''))
      .pipe(Effect.mapError(failure));
    return {endpoint, configured: true};
  });
  readonly saveEffect = Effect.fn('PinningSettings.save')(function*(this: PinningSettings, input: unknown): Effect.fn.Return<PinningStatus, PinningSettingsError> {
    const config = yield* Schema.decodeUnknownEffect(PinningConfiguration)(input).pipe(Effect.mapError(failure));
    const endpoint = yield* Schema.decodeUnknownEffect(PinningEndpoint)(new URL(config.endpoint).href.replace(/\/+$/, ''))
      .pipe(Effect.mapError(failure));
    yield* io(() => this.#storage.setAccessLevel({accessLevel: 'TRUSTED_CONTEXTS'}));
    yield* io(() => this.#storage.set({[KEY]: {endpoint, token: config.token}}));
    return {endpoint, configured: true};
  }, effect => this.#exclusive(effect));
  readonly removeEffect = Effect.fn('PinningSettings.remove')(function*(this: PinningSettings): Effect.fn.Return<PinningStatus, PinningSettingsError> {
    yield* io(() => this.#storage.setAccessLevel({accessLevel: 'TRUSTED_CONTEXTS'})).pipe(Effect.catch(() => Effect.void));
    yield* io(() => this.#storage.remove(KEY));
    return {endpoint: null, configured: false};
  }, effect => this.#exclusive(effect));
  readonly forgetRequestsEffect = Effect.fn('PinningSettings.forgetRequests')(function*(this: PinningSettings): Effect.fn.Return<boolean, PinningSettingsError> {
    yield* io(() => this.#storage.remove(REQUESTS));
    return true;
  }, effect => this.#exclusive(effect));
  readonly #configuration = Effect.fn('PinningSettings.configuration')(function*(this: PinningSettings) {
    yield* io(() => this.#storage.setAccessLevel({accessLevel: 'TRUSTED_CONTEXTS'}));
    const raw = yield* io(() => this.#storage.get(KEY));
    const stored = yield* Schema.decodeUnknownEffect(Stored, {onExcessProperty: 'error'})(raw).pipe(Effect.mapError(failure));
    const config = stored[KEY];
    if (!config) return yield* Effect.fail(failure());
    const endpoint = yield* Schema.decodeUnknownEffect(PinningEndpoint)(new URL(config.endpoint).href.replace(/\/+$/, '')).pipe(Effect.mapError(failure));
    return {...config, endpoint};
  });
  readonly #rows = Effect.fn('PinningSettings.requests')(function*(this: PinningSettings) {
    const raw = yield* io(() => this.#storage.get(REQUESTS));
    return (yield* Schema.decodeUnknownEffect(StoredRequests)(raw).pipe(Effect.mapError(failure)))[REQUESTS] ?? [];
  });
  readonly #http = Effect.fn('PinningSettings.http')(function*(this: PinningSettings, config: typeof PinningConfiguration.Type,
    path: string, method: 'GET' | 'POST' | 'DELETE', body?: unknown) {
    return yield* Effect.tryPromise({try: async signal => {
      signal.throwIfAborted();
      const url = new URL(config.endpoint + path);
      const base = new URL(config.endpoint), prefix = base.pathname.replace(/\/+$/, '') + '/pins';
      if (url.origin !== base.origin || !(url.pathname === prefix || url.pathname.startsWith(prefix + '/'))) throw failure();
      const response = await this.#fetch(url.href, {method, mode: 'cors', redirect: 'error', credentials: 'omit',
        referrerPolicy: 'no-referrer', cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
        headers: {Authorization: `Bearer ${config.token}`, ...(body === undefined ? {} : {'Content-Type': 'application/json'})},
        ...(body === undefined ? {} : {body: JSON.stringify(body)})});
      if (response.redirected || response.status !== (method === 'GET' ? 200 : 202)) {
        await response.body?.cancel(); throw failure();
      }
      if (method === 'DELETE') {await response.body?.cancel(); return null;}
      if (response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {await response.body?.cancel(); throw failure();}
      const reader = response.body?.getReader();
      if (!reader) throw failure();
      const chunks: Uint8Array[] = []; let length = 0;
      try {
        for (;;) {
          const {done, value} = await reader.read();
          if (done) break;
          length += value.length;
          if (length > 16384) throw failure();
          chunks.push(value);
        }
      } finally {await reader.cancel(); reader.releaseLock();}
      const bytes = new Uint8Array(length); let offset = 0;
      for (const chunk of chunks) {bytes.set(chunk, offset); offset += chunk.length;}
      const text = new TextDecoder('utf-8', {fatal: true}).decode(bytes);
      return Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))(text);
    }, catch: failure});
  });
  readonly requestEffect = Effect.fn('PinningSettings.request')(function*(this: PinningSettings,
    target: {blobHash: string; cid: string; origins?: readonly string[]}, action: 'request' | 'refresh' | 'cancel' | 'status' | 'forget' = 'status'): Effect.fn.Return<RemotePinStatus, PinningSettingsError> {
    const verified = yield* Schema.decodeUnknownEffect(Target)(target).pipe(Effect.mapError(failure));
    yield* io(() => this.#storage.setAccessLevel({accessLevel: 'TRUSTED_CONTEXTS'}));
    let rows = yield* this.#rows();
    let row = rows.find(row => row.blobHash === target.blobHash);
    if (action === 'status') return {endpoint: row?.endpoint ?? null, state: row?.state ?? 'none'};
    if (action === 'forget') {
      if (!row) return yield* Effect.fail(failure());
      yield* io(() => this.#storage.set({[REQUESTS]: rows.filter(item => item.blobHash !== target.blobHash)}));
      return {endpoint: null, state: 'none'};
    }
    const config = yield* this.#configuration();
    if (row && row.endpoint !== config.endpoint && !(action === 'request' && row.state === 'canceled')) return yield* Effect.fail(failure());
    if (action === 'request') {
      if (row && row.state !== 'canceled') return {endpoint: row.endpoint, state: row.state};
      if (!row && rows.length >= 100) return yield* Effect.fail(failure());
      row = {blobHash: verified.blobHash, cid: verified.cid, endpoint: config.endpoint, operation: crypto.randomUUID(), state: 'unknown'};
      const intent = row;
      rows = [...rows.filter(item => item.blobHash !== target.blobHash), intent];
      // Persist before POST; any interruption/restart remains ambiguous, never an automatic duplicate.
      yield* io(() => this.#storage.set({[REQUESTS]: rows}));
      const response = yield* this.#http(config, '/pins', 'POST', {cid: target.cid, ...(verified.origins ? {origins: verified.origins} : {}), meta: {emberpage_operation: intent.operation}})
        .pipe(Effect.flatMap(raw => Schema.decodeUnknownEffect(ProviderPin)(raw).pipe(Effect.mapError(failure))));
      if (response.requestid.includes(config.token) || response.pin.cid !== intent.cid || response.pin.meta?.emberpage_operation !== intent.operation)
        return yield* Effect.fail(failure());
      row = {...intent, requestId: response.requestid, state: response.status};
    } else {
      if (!row) return yield* Effect.fail(failure());
      if (row.state === 'canceled') return {endpoint: row.endpoint, state: row.state};
      const owned = row;
      let response: typeof ProviderPin.Type;
      if (owned.requestId) {
        response = yield* this.#http(config, '/pins/' + encodeURIComponent(owned.requestId), 'GET')
          .pipe(Effect.flatMap(raw => Schema.decodeUnknownEffect(ProviderPin)(raw).pipe(Effect.mapError(failure))));
        if (response.requestid !== owned.requestId) return yield* Effect.fail(failure());
      } else {
        const query = new URLSearchParams({cid: owned.cid, status: 'queued,pinning,pinned,failed', limit: '10',
          meta: JSON.stringify({emberpage_operation: owned.operation})});
        const found = yield* this.#http(config, '/pins?' + query.toString(), 'GET')
          .pipe(Effect.flatMap(raw => Schema.decodeUnknownEffect(ProviderResults)(raw).pipe(Effect.mapError(failure))));
        const matches = found.results.filter(item => item.pin.cid === owned.cid && item.pin.meta?.emberpage_operation === owned.operation);
        if (found.count !== 1 || matches.length !== 1) return yield* Effect.fail(failure());
        const first = matches[0]; if (!first) return yield* Effect.fail(failure()); response = first;
      }
      if (response.requestid.includes(config.token) || response.pin.cid !== owned.cid || response.pin.meta?.emberpage_operation !== owned.operation)
        return yield* Effect.fail(failure());
      row = {...owned, requestId: response.requestid, state: response.status};
      if (action === 'cancel') {
        // Store the resolved owner before DELETE, so a lost reply remains recoverable.
        const resolved = {...row, state: 'unknown' as const};
        rows = rows.map(item => item.blobHash === resolved.blobHash ? resolved : item);
        yield* io(() => this.#storage.set({[REQUESTS]: rows}));
        yield* this.#http(config, '/pins/' + encodeURIComponent(response.requestid), 'DELETE');
        row = {...row, state: 'canceled'};
      }
    }
    const completed = row;
    yield* io(() => this.#storage.set({[REQUESTS]: rows.map(item => item.blobHash === target.blobHash ? completed : item)}));
    return {endpoint: row.endpoint, state: row.state};
  }, effect => this.#exclusive(effect));

}
