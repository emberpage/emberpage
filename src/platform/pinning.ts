import {Effect, Schema} from 'effect';
import {PinningConfiguration, PinningEndpoint, type PinningStatus} from '../domain/pinning.ts';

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

/** Secrets stay in trusted local extension storage; no token read reply or network request. */
export class PinningSettings {
  readonly #storage: SettingsStorage;
  constructor(storage: SettingsStorage = chrome.storage.local) {this.#storage = storage;}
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
  });
  readonly removeEffect = Effect.fn('PinningSettings.remove')(function*(this: PinningSettings): Effect.fn.Return<PinningStatus, PinningSettingsError> {
    yield* io(() => this.#storage.setAccessLevel({accessLevel: 'TRUSTED_CONTEXTS'})).pipe(Effect.catch(() => Effect.void));
    yield* io(() => this.#storage.remove(KEY));
    return {endpoint: null, configured: false};
  });
}
