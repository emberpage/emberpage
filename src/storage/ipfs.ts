import { Clock, Effect, Schema } from 'effect';
import { MAX_ARTICLE_BYTES } from '../domain/article.ts';
import { IndexedRecords } from './indexeddb.ts';
import { BoundaryError, IpfsQuotaError } from '../domain/errors.ts';

const reservationSchema = Schema.Struct({
  blobHash: Schema.String,
  size: Schema.Int,
  cid: Schema.optionalKey(Schema.String),
  disabled: Schema.optionalKey(Schema.Boolean)
});
type Reservation = typeof reservationSchema.Type;
const readBudgetSchema = Schema.Struct({
  id: Schema.Literal('reads'),
  windowStartedAt: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  usedBytes: Schema.Int.check(Schema.isBetween({minimum: 0, maximum: 64 * 1024 * 1024})),
  availableAt: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
});
type ReadBudget = typeof readBudgetSchema.Type;

/** Conservative block-read budget: includes local reads, not protocol/wire overhead. */
export class IpfsReadBudget {
  readonly #records: IndexedRecords<ReadBudget>;
  readonly #now: () => number;
  readonly #wait: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
  constructor({
    name = 'emberpage-mesh-read-budget-v1',
    indexedDB = globalThis.indexedDB,
    now = () => Effect.runSync(Clock.currentTimeMillis),
    wait = (milliseconds: number, signal?: AbortSignal) => Effect.runPromise(Effect.sleep(milliseconds), {signal})
  }: {name?: string; indexedDB?: IDBFactory; now?: () => number;
    wait?: (milliseconds: number, signal?: AbortSignal) => Promise<void>} = {}) {
    this.#records = new IndexedRecords({name, indexedDB});
    this.#now = now;
    this.#wait = wait;
  }
  async take(bytes: number, signal?: AbortSignal): Promise<void> {
    Schema.decodeUnknownSync(Schema.Int.check(Schema.isBetween({minimum: 1, maximum: MAX_ARTICLE_BYTES})))(bytes);
    signal?.throwIfAborted();
    let availableAt = 0;
    await this.#records.update(records => {
      signal?.throwIfAborted();
      const now = this.#now();
      const previous = records[0] === undefined ? undefined : Schema.decodeUnknownSync(readBudgetSchema)(records[0]);
      const current = !previous || now - previous.windowStartedAt >= 3600000
        ? {id: 'reads' as const, windowStartedAt: now, usedBytes: 0, availableAt: now} : previous;
      if (current.usedBytes + bytes > 64 * 1024 * 1024)
        throw new Error('Mesh block reads reached their hourly bandwidth limit.');
      availableAt = Math.max(now, current.availableAt) + Math.ceil(bytes * 1000 / (256 * 1024));
      if (availableAt - now > 8000)
        throw new Error('Mesh block reads are busy. Try again shortly.');
      return [{...current, usedBytes: current.usedBytes + bytes, availableAt}];
    });
    // Commit before releasing bytes; cancellation/crashes retain the conservative debit.
    signal?.throwIfAborted();
    await this.#wait(Math.max(0, availableAt - this.#now()), signal);
    signal?.throwIfAborted();
  }
}

/** Durable conservative quota accounting, independent of article-cache eviction. */
export class IpfsReservations {
  readonly #records: IndexedRecords<Reservation>;
  constructor({
    name = 'emberpage-ipfs-pins-v1',
    indexedDB = globalThis.indexedDB
  }: { name?: string; indexedDB?: IDBFactory } = {}) {
    this.#records = new IndexedRecords({
      name,
      indexedDB,
      keyPath: 'blobHash'
    });
  }
  reserve(blobHash: string, size: number, cid?: string) {
    return Effect.runPromise(
      Effect.tryPromise({
        try: async () => {
          const input = Schema.decodeUnknownSync(reservationSchema)({
            blobHash,
            size,
            ...(cid === undefined ? {} : { cid })
          });
          if (
            !/^[a-f0-9]{64}$/.test(blobHash) ||
            size < 1 ||
            size > MAX_ARTICLE_BYTES ||
            (cid !== undefined && cid.length > 128)
          )
            throw new Error('Invalid IPFS reservation.');
          let created = false;
          await this.#records.update((raw) => {
            const records = this.#validate(raw);
            const existing = records.find(
              (record) => record.blobHash === blobHash
            );
            if (existing?.disabled) throw new Error('Contribution is off for this file. Explicitly enable it before sharing.');
            if (existing?.cid && cid && existing.cid !== cid) throw new Error('Conflicting original snapshot CID.');
            if (existing && existing.size !== size)
              throw new Error('Conflicting IPFS reservation.');
            created = !existing;
            const others = records.filter(
              (record) => record.blobHash !== blobHash
            );
            if (
              (!existing && others.filter(record => record.disabled).length >= 1000) ||
              others.filter(record => record.size > 0).length >= 100 ||
              others.reduce((sum, record) => sum + record.size, 0) + size >
                16 * 1024 * 1024
            )
              throw new IpfsQuotaError({
                message:
                  'The IPFS mirror limit is full. Remove contributed copies in Manage to free space.'
              });
            return [...others, { ...existing, ...input }];
          });
          return created;
        },
        catch: (cause) =>
          cause instanceof IpfsQuotaError ? cause : BoundaryError.from(cause)
      })
    );
  }
  async list() {
    return (await this.#records.update(records => this.#validate(records))).filter(record => record.size > 0);
  }
  #validate(records: Reservation[]) {
    if (records.length > 1100 || JSON.stringify(records).length > 256 * 1024) throw new Error('Invalid IPFS contribution policy size.');
    return records.map(record => {
      const value = Schema.decodeUnknownSync(reservationSchema)(record);
      if (!/^[a-f0-9]{64}$/.test(value.blobHash) || value.size < 0 || value.size > MAX_ARTICLE_BYTES ||
        (value.size === 0 && !value.disabled) || (value.cid !== undefined && value.cid.length > 128)) throw new Error('Invalid IPFS contribution policy.');
      return value;
    });
  }
  async disabled(blobHash: string) {
    return (await this.#records.update(records => this.#validate(records))).some(record => record.blobHash === blobHash && record.disabled);
  }
  async quarantined() {
    return (await this.list()).some(record => record.disabled);
  }
  async setDisabled(blobHash: string, disabled: boolean) {
    if (!/^[a-f0-9]{64}$/.test(blobHash)) throw new Error('Invalid IPFS contribution policy.');
    await this.#records.update(raw => {
      const records = this.#validate(raw);
      const current = records.find(record => record.blobHash === blobHash);
      if (disabled && !current && records.filter(record => record.disabled).length >= 1000)
        throw new Error('The per-file contribution preference limit is full. Pause all contributions instead.');
      const others = records.filter(record => record.blobHash !== blobHash);
      if (!disabled && !current?.size) return others;
      return [...others, {...current, blobHash, size: current?.size ?? 0, disabled}];
    });
  }
  release(blobHash: string) {
    return this.#records
      .update((raw) =>
        this.#validate(raw).flatMap(record => record.blobHash !== blobHash ? [record] : record.disabled ? [{blobHash, size: 0, disabled: true}] : [])
      )
      .then(() => undefined);
  }
}
