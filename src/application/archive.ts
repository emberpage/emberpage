import { Deferred, Effect, Exit, Fiber, Schema, Semaphore } from "effect";
import {isSnapshotRoute} from "../domain/routes.ts";
import {isSnapshotCid} from "../domain/cid.ts";
import { normalizeUrl } from "../domain/url.ts";
import { encodeArticle } from "../domain/article.ts";
import { filterCandidates, rankCandidates } from "../domain/candidates.ts";
import type {
  Article,
  ArticleCopy,
  ArticleNetwork,
  Inspection,
  Listing,
  PopularEntry,
  Rating,
  ShareReceipt,
  ShareResult,
  SavedCopySummary,
  Vote,
} from "../domain/types.ts";

class ArchiveError extends Schema.TaggedError<ArchiveError>()("ArchiveError", {
  message: Schema.String,
  cause: Schema.Unknown,
}) {}
const failure = (cause: unknown) =>
  new ArchiveError({
    message:
      cause instanceof Error ? cause.message : "The archive operation failed.",
    cause,
  });
const io = <A>(operation: () => PromiseLike<A>) =>
  Effect.tryPromise({ try: operation, catch: failure }).pipe(Effect.uninterruptible);
const rejected = (message: string) => Effect.fail(failure(new Error(message)));
const cleanupFailure = (cause: Error) => new ArchiveError({cause,
  message: `${cause.message} If cleanup keeps failing, use Options → Reset contributions. Saved articles stay; all contributions stop.`});
type EligibleCopy = ArticleCopy & { listedAt: number };
interface CopyStore {
  saveRecord(
    copy: ArticleCopy,
    options?: { shared?: boolean; pendingShare?: boolean },
  ): Promise<ArticleCopy>;
  getRecord(hash: string): Promise<ArticleCopy | null>;
  listRecords(url?: string): Promise<ArticleCopy[]>;
  listSummaries(url?: string): Promise<SavedCopySummary[]>;
  setPending(hash: string, value: boolean): Promise<unknown>;
  retainForMesh(hash: string): Promise<unknown>;
  releaseFromMesh(blobHash: string): Promise<unknown>;
  setShared(hash: string, value: boolean, listedAt: number, knownCid?: string): Promise<unknown>;
  deleteRecord(hash: string): Promise<unknown>;
  clear(): Promise<unknown>;
  resetContributions(): Promise<unknown>;
  selectedContribution(enabled?: boolean): Promise<boolean>;
}
interface ArchiveOptions {
  network: ArticleNetwork;
  contributions: {list(): Promise<readonly {blobHash: string; size: number; cid?: string}[]>; disabled(blobHash: string): Promise<boolean>};
  copies: CopyStore;
  catalog: {
    ingest(listings: Listing[]): Promise<unknown>;
    list(): Promise<Listing[]>;
  };
  votes: {
    ingest(votes: Vote[]): Promise<unknown>;
    summarize(hash: string): Promise<Rating>;
  };
  receipts: {
    get(hash: string): Promise<ShareReceipt | null>;
    put(
      receipt: ShareReceipt,
    ): Promise<ShareReceipt>;
    delete(hash: string): Promise<unknown>;
    clear(): Promise<unknown>;
  };
  inspect(this: void, article: Article): Promise<Inspection> | Inspection;
}

/** Allocate downloads fairly; claimed content hashes are not verified identities yet. */
function discoveryCandidates(listings: Listing[]) {
  type Claim = { listings: Listing[]; listedAt: number };
  const claims = new Map<string, Claim>();
  for (const listing of listings) {
    const binding = JSON.stringify([listing.cid, listing.blobHash, listing.size, listing.urlHash,
      listing.contentHash, listing.url, listing.title, listing.byline, listing.capturedAt]);
    const existing = claims.get(binding);
    if (existing) {
      existing.listings.push(listing);
      existing.listedAt = Math.min(existing.listedAt, listing.createdAt);
      continue;
    }
    const claim = {listings:[listing], listedAt:listing.createdAt};
    claims.set(binding, claim);
  }
  const publishers = new Map<string, number>();
  const selected: {listing: Listing & {listedAt:number}; routes: string[]}[] = [];
  for (const claim of claims.values()) {
    const listing = claim.listings.find(entry => (publishers.get(entry.pubkey) || 0) < 4);
    if (!listing) continue;
    publishers.set(listing.pubkey, (publishers.get(listing.pubkey) || 0) + 1);
    selected.push({listing: {...listing, listedAt:claim.listedAt},
      routes: [...new Set(claim.listings.flatMap(entry => entry.routes))].slice(0,12)});
    if (selected.length === 20) break;
  }
  return selected;
}

/** Owns explicit share workflows and the distinction between private and public copies. */
export class ArticleArchive {
  readonly #network: ArchiveOptions["network"];
  #policyEpoch = 0;
  #admissionEpoch = 0;
  readonly #policyGate = Semaphore.makeUnsafe(1);
  #policyStops = 0;
  readonly #selected = new Map<string, {fiber: Fiber.Fiber<ShareResult, Error>; requestId: string; copyId: string}>();
  readonly #contributions: ArchiveOptions["contributions"];
  readonly #copies: ArchiveOptions["copies"];
  readonly #catalog: ArchiveOptions["catalog"];
  readonly #votes: ArchiveOptions["votes"];
  readonly #receipts: ArchiveOptions["receipts"];
  readonly #inspect: ArchiveOptions["inspect"];
  readonly #activeCopies = new Set<string>();
  #maintenance: "pause" | "clear" | "reset" | null = null;
  readonly #discoveries = new Map<string, Deferred.Deferred<
    { entries: PopularEntry[]; warning: string }, Error
  >>();

  constructor(options: ArchiveOptions) {
    this.#network = options.network;
    this.#contributions = options.contributions;
    this.#copies = options.copies;
    this.#catalog = options.catalog;
    this.#votes = options.votes;
    this.#receipts = options.receipts;
    this.#inspect = options.inspect;
  }
  readonly #mutateCopy = Effect.fn("ArticleArchive.mutateCopy")(function* <A>(
    this: ArticleArchive, hash: string, operation: Effect.Effect<A, Error>,
  ) {
    return yield* Effect.scoped(Effect.gen({self: this}, function* () {
      yield* Effect.acquireRelease(
        Effect.try({try: () => {
          if (this.#maintenance)
            throw new Error(this.#maintenance === "pause"
              ? "Wait for contribution to pause before sharing."
              : "Wait for archive cleanup to finish.");
          if (this.#activeCopies.has(hash))
            throw new Error("Wait for this copy's current operation to finish.");
          this.#activeCopies.add(hash);
        }, catch: failure}),
        () => Effect.sync(() => {this.#activeCopies.delete(hash);}),
      );
      return yield* operation;
    }));
  });
  readonly #maintain = Effect.fn("ArticleArchive.maintain")(function* (
    this: ArticleArchive, mode: "pause" | "clear" | "reset", operation: Effect.Effect<void, Error>,
  ) {
    return yield* Effect.scoped(Effect.gen({self: this}, function* () {
      yield* Effect.acquireRelease(
        Effect.try({try: () => {
          if (this.#maintenance || this.#activeCopies.size || this.#discoveries.size)
            throw new Error(mode === "pause"
              ? "Wait for sharing to finish before pausing contribution."
              : mode === "reset" ? "Wait for archive operations to finish before resetting contributions."
              : "Wait for archive operations to finish before clearing copies.");
          this.#maintenance = mode;
        }, catch: failure}),
        () => Effect.sync(() => {this.#maintenance = null;}),
      );
      yield* operation;
    })).pipe(Effect.uninterruptible);
  });
  readonly #inspectEffect = (
    article: Article,
  ): Effect.Effect<Inspection, ArchiveError> =>
    io(() => Promise.resolve(this.#inspect(article)));
  readonly #eligible = (copies: ArticleCopy[]) =>
    io(() =>
      filterCandidates(copies, {
        inspect: (article) => this.#inspect(article),
      }),
    );

  readonly saveEffect = Effect.fn("ArticleArchive.save")(function* (
    this: ArticleArchive,
    article: Article,
    { share = false }: { share?: boolean } = {},
  ): Effect.fn.Return<ShareResult, Error> {
    const inspection: Inspection = yield* this.#inspectEffect(article);
    const copy: ArticleCopy = yield* io(() =>
      encodeArticle({ ...article, content: inspection.content }),
    );
    return yield* this.#mutateCopy(copy.contentHash, Effect.gen({self: this}, function* () {
      const saved = yield* io(() => this.#copies.saveRecord(copy, {pendingShare: share}));
      if (share) return yield* this.#shareEffect(saved);
      yield* this.#discardShareEffect(saved);
      return { contentHash: saved.contentHash, copyId: saved.id ?? saved.blobHash, shared: saved.shared === true };
    }));
  });

  readonly #shareEffect = Effect.fn("ArticleArchive.share")(function* (
    this: ArticleArchive,
    copy: ArticleCopy,
    automaticEpoch?: number,
  ): Effect.fn.Return<ShareResult, Error> {
    const localId = copy.id ?? copy.blobHash;
    let receipt: ShareReceipt | null = null;
    let listing: (Listing & {warning?: string}) | undefined;
    const workflow = Effect.gen({ self: this }, function* () {
      return yield* Effect.gen({ self: this }, function* (): Effect.fn.Return<
        ShareResult,
        Error
      > {
        copy = yield* this.#ownedCopy(copy);
        if (automaticEpoch !== undefined) yield* this.#allowAutomatic(copy, automaticEpoch);
        if (automaticEpoch === undefined && (yield* io(() => this.#contributions.disabled(copy.blobHash))))
          yield* this.#discardShareEffect(copy);
        if (!(yield* io(() => this.#copies.setPending(localId, true))))
          return yield* rejected(
            "This saved copy was removed. Open the original page and choose Save article again.",
          );
        const pendingReceipt = yield* io(() => this.#receipts.get(copy.contentHash));
        if (pendingReceipt && (pendingReceipt.blobHash !== copy.blobHash ||
          (pendingReceipt.copyId ?? pendingReceipt.blobHash) !== localId))
          return yield* rejected("Finish or cancel this article's other pending file before sharing this copy.");
        receipt = pendingReceipt;
        if (
          !(yield* this.#eligible([
            { ...copy, listedAt: copy.listedAt ?? Date.now() },
          ])).length
        ) {
          if (!receipt)
            yield* io(() => this.#copies.setPending(localId, false));
          return {
            contentHash: copy.contentHash,
            copyId: localId,
            shared: false,
            localSaved: true,
            validationError:
              "This copy is too short or incomplete to share. You can keep it on this device.",
          };
        }
        if (!receipt)
          receipt = yield* io(() =>
            this.#receipts.put({
              contentHash: copy.contentHash,
              copyId: localId,
              blobHash: copy.blobHash,
              size: copy.size,
              pinned: false,
            }),
          );
        {
          // Reserve the visible archive record before a pin can survive cancellation.
          yield* io(() => this.#copies.retainForMesh(localId));
          // Idempotent local pins refresh the live peer routes on each explicit retry.
          if (automaticEpoch !== undefined) yield* this.#allowAutomatic(copy, automaticEpoch);
          receipt = {
            ...(yield* this.#network.pinEffect(copy, automaticEpoch === undefined ? "explicit" : "automatic")),
            contentHash: copy.contentHash,
            copyId: localId,
            pinned: true,
          };
          const saved = receipt;
          yield* io(() => this.#receipts.put(saved));
        }
        if (!receipt.cid) return yield* rejected("The preserved file address was not saved. Retry sharing.");
        if (!receipt.routes) return yield* rejected("The peer address was not saved. Retry sharing.");
        if (automaticEpoch !== undefined) yield* this.#allowAutomatic(copy, automaticEpoch);
        listing = yield* this.#network.publishListingEffect(copy, {cid:receipt.cid,blobHash:receipt.blobHash,size:receipt.size,routes:receipt.routes});
        const accepted = listing;
        yield* io(() =>
          this.#copies.setShared(localId, true, accepted.createdAt, accepted.cid),
        );
        yield* io(() => this.#catalog.ingest([accepted]));
        yield* io(() => this.#receipts.delete(copy.contentHash));
        yield* io(() => this.#copies.setPending(localId, false));
        return { contentHash: copy.contentHash, copyId: localId, shared: true, pinned: true, cid: receipt.cid, ...(accepted.warning ? {warning:accepted.warning} : {}) };
      }).pipe(
        Effect.catch((error) => {
          if (listing)
            return Effect.succeed<ShareResult>({
              contentHash: copy.contentHash,
              copyId: localId,
              shared: true,
              localSaved: true,
              pinned: true,
              ...(receipt?.cid ? {cid:receipt.cid} : {}),
              warning:
                "Shared publicly, but the saved status could not be updated. Check Options → Manage saved articles.",
            });
          if (receipt)
            return Effect.succeed<ShareResult>({
              contentHash: copy.contentHash,
              copyId: localId,
              shared: false,
              localSaved: true,
              pinned: receipt.pinned,
              ...(receipt.cid ? {cid:receipt.cid} : {}),
              shareError: error.message,
            });
          return io(() =>
            this.#copies.setPending(localId, false),
          ).pipe(Effect.andThen(Effect.fail(error)));
        }),
      );
    });
    return yield* Effect.scoped(workflow);
  });

  readonly #discardShareEffect = Effect.fn("ArticleArchive.discardShare")(
    function* (this: ArticleArchive, copy: Pick<ArticleCopy, "id" | "contentHash" | "blobHash">) {
      const receipt = yield* io(() => this.#receipts.get(copy.contentHash));
      const localId = copy.id ?? copy.blobHash;
      if (receipt && receipt.blobHash === copy.blobHash && (receipt.copyId ?? receipt.blobHash) === localId)
        yield* io(() => this.#receipts.delete(copy.contentHash));
      yield* io(() => this.#copies.setPending(localId, false));
    },
  );
  readonly discardShareEffect = Effect.fn("ArticleArchive.cancelSharing")(function* (
    this: ArticleArchive, id: string,
  ) {
    const copy = yield* this.#summaryEffect(id);
    if (copy) yield* this.#mutateCopy(copy.contentHash, this.#discardShareEffect(copy));
  });

  readonly #discoverEffect = Effect.fn("ArticleArchive.discover")(function* (
    this: ArticleArchive,
    url: string,
  ) {
    const query = yield* this.#network.queryListingsEffect(url);
    const fresh = query.records.filter(listing => listing.url === url);
    const directoryWarning = query.warning || "";
    yield* io(() => this.#catalog.ingest(fresh));
    const listings = (yield* io(() => this.#catalog.list())).filter(listing => listing.url === url);
    const budget = { remainingBytes: 16 * 1024 * 1024 };
    const inspected = (yield* Effect.forEach(
      discoveryCandidates(listings),
      ({listing, routes}) =>
        Effect.gen({ self: this }, function* () {
          const copy = {
            ...(yield* this.#network.readArticleEffect(listing, { budget, routes })),
            listedAt: listing.listedAt,
          };
          const [eligible] = yield* this.#eligible([copy]);
          if (!eligible) return null;
          return eligible;
        }).pipe(Effect.catch(() => Effect.succeed(null))),
      { concurrency: 2 },
    )).filter(copy => copy !== null);
    const snapshots = new Map<string, EligibleCopy>();
    for (const copy of inspected) {
      const previous = snapshots.get(copy.blobHash);
      if (previous) previous.listedAt = Math.min(previous.listedAt, copy.listedAt);
      else snapshots.set(copy.blobHash, copy);
    }
    const accepted = (yield* Effect.forEach([...snapshots.values()],
      copy => Effect.gen({self: this}, function*() {
        const previous = yield* io(() => this.#copies.getRecord(copy.blobHash));
        const owned = yield* this.#ownedCopy(previous ?? copy);
        const selected = owned.knownCid ? {...copy, knownCid: owned.knownCid,
          dag: owned.dag ?? (copy.knownCid === owned.knownCid ? copy.dag : undefined)} : copy;
        const saved = yield* io(() => this.#copies.saveRecord(selected, {shared:true}));
        return {...copy, id: saved.id, knownCid: saved.knownCid, dag: saved.dag};
      }).pipe(Effect.catch(() => Effect.succeed(null))),
      {concurrency:2})).filter(copy => copy !== null);
    let warning = directoryWarning;
    if (accepted.length) {
      const ratingsWarning = yield* Effect.gen({ self: this }, function* () {
        const votes = yield* this.#network.queryVotesEffect(
          accepted.map((copy) => ({
            urlHash: copy.urlHash,
            contentHash: copy.contentHash,
          })),
        );
        yield* io(() => this.#votes.ingest(votes.records));
        return votes.warning || "";
      }).pipe(
        Effect.catch(() =>
          Effect.succeed(
            "Articles loaded, but ratings could not be refreshed.",
          ),
        ),
      );
      warning = [directoryWarning, ratingsWarning].filter(Boolean).join(" ");
    }
    return { entries: yield* this.#entriesEffect(accepted), warning };
  });
  readonly browseEffect = Effect.fn("ArticleArchive.browse")(function* (
    this: ArticleArchive,
    rawUrl: string,
  ) {
    if (this.#maintenance)
      return yield* rejected("Wait for archive cleanup to finish before finding copies.");
    const url = yield* Effect.try({try: () => normalizeUrl(rawUrl), catch: failure});
    const { pending, owner } = yield* Effect.sync(() => {
      const existing = this.#discoveries.get(url);
      if (existing) return { pending: existing, owner: false };
      if (this.#discoveries.size >= 2) return { pending: null, owner: false };
      const pending = Deferred.makeUnsafe<
        { entries: PopularEntry[]; warning: string },
        Error
      >();
      this.#discoveries.set(url, pending);
      return { pending, owner: true };
    });
    if (!pending) return yield* rejected("Wait for an article search to finish before searching another page.");
    if (!owner) return yield* Deferred.await(pending);
    return yield* this.#discoverEffect(url).pipe(
      Effect.onExit((exit) => Deferred.done(pending, exit).pipe(Effect.asVoid)),
      Effect.ensuring(
        Effect.sync(() => {
          if (this.#discoveries.get(url) === pending) this.#discoveries.delete(url);
        }),
      ),
    );
  });
  readonly #entriesEffect = Effect.fn("ArticleArchive.entries")(function* (
    this: ArticleArchive,
    copies: EligibleCopy[],
  ) {
    const grouped = new Map<string, EligibleCopy>();
    for (const copy of copies) {
      const previous = grouped.get(copy.contentHash);
      if (previous) previous.listedAt = Math.min(previous.listedAt, copy.listedAt);
      else grouped.set(copy.contentHash, {...copy});
    }
    const snapshots = [...grouped.values()];
    const pairs = yield* Effect.forEach(
      snapshots,
      (copy) =>
        io(() => this.#votes.summarize(copy.contentHash)).pipe(
          Effect.map((rating) => [copy.contentHash, rating] as const),
        ),
      { concurrency: 2 },
    );
    const ratings = new Map(pairs);
    return rankCandidates(snapshots, ratings).map(
      (copy: EligibleCopy & { score: number }) => ({
        contentHash: copy.contentHash,
        copyId: copy.id ?? copy.blobHash,
        urlHash: copy.urlHash,
        url: copy.article.url,
        title: copy.article.title,
        byline: copy.article.byline,
        capturedAt: copy.article.capturedAt,
        listedAt: copy.listedAt,
        score: copy.score,
        rating: ratings.get(copy.contentHash),
      }),
    );
  });
  readonly localCatalogEffect = Effect.fn("ArticleArchive.localCatalog")(
    function* (this: ArticleArchive, rawUrl: string) {
      const url = yield* Effect.try({try: () => normalizeUrl(rawUrl), catch: failure});
      const copies = (yield* io(() => this.#copies.listRecords(url))).filter((record) => record.shared && record.article.url === url);
      return yield* this.#entriesEffect(yield* this.#eligible(copies));
    },
  );
  readonly #ownedCopy = Effect.fn("ArticleArchive.snapshotOwner")(function*(this: ArticleArchive, copy: ArticleCopy) {
    const pending = yield* io(() => this.#receipts.get(copy.contentHash));
    const receiptCid = pending?.blobHash === copy.blobHash && pending.size === copy.size &&
      (pending.copyId ?? pending.blobHash) === (copy.id ?? copy.blobHash) ? pending.cid : undefined;
    const retained = (yield* io(() => this.#contributions.list())).find(row => row.blobHash === copy.blobHash && row.size === copy.size);
    const roots = [copy.knownCid, receiptCid, retained?.cid].filter((cid): cid is string => cid !== undefined);
    if (roots.some(cid => !isSnapshotCid(cid)) || new Set(roots).size > 1)
      return yield* rejected("The saved snapshot CID conflicts with an unfinished or retained contribution. Stop that contribution or finish its pending share before changing this file.");
    return roots[0] ? {...copy, knownCid: roots[0]} : copy;
  });
  readonly #summaryEffect = Effect.fn("ArticleArchive.selectCopy")(function* (this: ArticleArchive, id: string) {
    const summaries = yield* io(() => this.#copies.listSummaries());
    const exact = summaries.find(copy => copy.id === id);
    if (exact) return exact;
    const pending = yield* io(() => this.#receipts.get(id));
    return (pending ? summaries.find(copy => copy.id === (pending.copyId ?? pending.blobHash)) : undefined) ??
      summaries.filter(copy => copy.contentHash === id).sort((a, b) =>
        Number(b.pendingShare) - Number(a.pendingShare) || Number(Boolean(b.meshRetained)) - Number(Boolean(a.meshRetained)) ||
        Number(b.shared) - Number(a.shared) || b.capturedAt - a.capturedAt || a.id.localeCompare(b.id))[0];
  });
  readonly recordEffect = Effect.fn("ArticleArchive.record")(function* (
    this: ArticleArchive, hash: string,
  ) {
    const selected = yield* this.#summaryEffect(hash);
    const record = selected ? yield* io(() => this.#copies.getRecord(selected.id)) : null;
    if (!record)
      return yield* rejected(
        "This saved copy was removed. Open the original page and choose Find saved copies or Save article.",
      );
    return record;
  });
  readonly pinningTargetEffect = Effect.fn("ArticleArchive.pinningTarget")(function*(this: ArticleArchive, id: string) {
    const copy = yield* this.#ownedCopy(yield* this.recordEffect(id));
    const pending = yield* io(() => this.#receipts.get(copy.contentHash));
    const retained = (yield* io(() => this.#contributions.list())).find(row => row.blobHash === copy.blobHash && row.size === copy.size);
    const receiptCid = pending?.blobHash === copy.blobHash && pending.size === copy.size &&
      (pending.copyId ?? pending.blobHash) === (copy.id ?? copy.blobHash) ? pending.cid : undefined;
    const cid = copy.knownCid ?? receiptCid ?? retained?.cid;
    if (!cid || !isSnapshotCid(cid)) return yield* rejected("This copy has no known IPFS address. Sharing is a separate explicit action; no provider request was made.");
    const hints = (yield* io(() => this.#catalog.list())).filter(listing => listing.cid === cid && listing.blobHash === copy.blobHash &&
      listing.size === copy.size && listing.contentHash === copy.contentHash && listing.urlHash === copy.urlHash).flatMap(listing => listing.routes);
    if (receiptCid === cid && pending?.routes) hints.push(...pending.routes);
    const origins = [...new Set(hints.filter(isSnapshotRoute))].slice(0, 3);
    return {blobHash: copy.blobHash, cid, ...(origins.length ? {origins} : {})};
  });
  readonly contributeEffect = Effect.fn("ArticleArchive.contribute")(function* (
    this: ArticleArchive, hash: string,
  ) {
    if (this.#maintenance) return yield* rejected(this.#maintenance === "pause" ? "Wait for contribution to pause before sharing." : "Wait for archive cleanup to finish before sharing.");
    if (this.#activeCopies.has(hash)) return yield* rejected("Wait for this copy's current operation to finish.");
    const copy = yield* this.recordEffect(hash);
    return yield* this.#mutateCopy(copy.contentHash, this.#shareEffect(copy));
  });

  readonly #allowAutomatic = Effect.fn("ArticleArchive.allowAutomatic")(function* (this: ArticleArchive, copy: ArticleCopy, epoch: number) {
    const enabled = yield* io(() => this.#copies.selectedContribution());
    const disabled = yield* io(() => this.#contributions.disabled(copy.blobHash));
    if (!copy.shared || !enabled || disabled || this.#policyEpoch !== epoch)
      return yield* rejected("Automatic contribution is off. Your saved article remains readable.");
  });
  readonly autoContributeEffect = Effect.fn("ArticleArchive.autoContribute")(function* (this: ArticleArchive, hash: string, requestId: string = crypto.randomUUID()): Effect.fn.Return<ShareResult | null, Error> {
    const epoch = this.#policyEpoch, admission = this.#admissionEpoch;
    const running = this.#selected.get(hash) ?? [...this.#selected.values()].find(active => active.copyId === hash);
    if (running && !this.#policyStops) return yield* Fiber.join(running.fiber);
    const copy = yield* this.recordEffect(hash);
    if (!copy.shared) return null;
    return yield* Effect.gen({self: this}, function* () {
      const selected = yield* this.#policyGate.withPermit(Effect.gen({self: this}, function* () {
        if (epoch !== this.#policyEpoch || admission !== this.#admissionEpoch || this.#policyStops)
          return yield* rejected("Contribution changed while this copy was opening. Choose Keep available to try again.");
        if (!(yield* io(() => this.#copies.selectedContribution())) || (yield* io(() => this.#contributions.disabled(copy.blobHash)))) return null;
        if (epoch !== this.#policyEpoch || admission !== this.#admissionEpoch || this.#policyStops)
          return yield* rejected("Contribution changed while this copy was opening. Choose Keep available to try again.");
        const existing = this.#selected.get(copy.blobHash);
        if (existing) return {fiber: existing.fiber, owner: false};
        if (this.#selected.size >= 2) return yield* rejected("Other copies are being contributed. Choose Keep available to try later.");
        const started = yield* Effect.forkChild(this.#mutateCopy(copy.contentHash, this.#shareEffect(copy, epoch)));
        this.#selected.set(copy.blobHash, {fiber: started, requestId, copyId: copy.id ?? copy.blobHash});
        return {fiber: started, owner: true};
      }));
      if (!selected) return null;
      const {fiber, owner} = selected;
      if (!owner) return yield* Fiber.join(fiber);
      return yield* Fiber.join(fiber).pipe(Effect.ensuring(Effect.gen({self: this}, function* () {
        yield* Fiber.interrupt(fiber);
        if (this.#selected.get(copy.blobHash)?.fiber === fiber) this.#selected.delete(copy.blobHash);
      })));
    }).pipe(Effect.catch(error => Effect.succeed({contentHash: copy.contentHash, copyId: copy.id ?? copy.blobHash,
      shared: copy.shared === true, shareError: `${error.message} Your article remains saved on this device.`})));
  });
  readonly cancelAutoEffect = Effect.fn("ArticleArchive.cancelAuto")(function* (this: ArticleArchive, hash: string, requestId: string) {
    const copy = yield* this.#summaryEffect(hash);
    const active = this.#selected.get(copy?.blobHash ?? hash);
    if (active?.requestId === requestId) yield* Fiber.interrupt(active.fiber);
  });
  readonly contributionPolicyEffect = Effect.fn("ArticleArchive.contributionPolicy")(function* (this: ArticleArchive, enabled?: boolean) {
    if (enabled === false) {yield* this.pauseEffect(); return false;}
    if (enabled === undefined) return yield* io(() => this.#copies.selectedContribution());
    if (this.#policyStops || this.#maintenance) return yield* rejected("Wait for contribution to stop before enabling it again.");
    const epoch = this.#policyEpoch;
    return yield* this.#policyGate.withPermit(Effect.gen({self: this}, function* () {
      if (this.#policyStops || this.#maintenance) return yield* rejected("Wait for contribution to stop before enabling it again.");
      const value = yield* io(() => this.#copies.selectedContribution(true));
      if (epoch !== this.#policyEpoch) return yield* rejected("Contribution was paused while this preference was being saved. Enable it again when ready.");
      return value;
    }));
  });
  readonly #stopContributions = Effect.fn("ArticleArchive.stopContributions")(function* (this: ArticleArchive,
    mode: "pause" | "reset" | "clear", operation: Effect.Effect<void, Error>) {
    this.#policyEpoch++;
    this.#admissionEpoch++;
    return yield* Effect.acquireUseRelease(Effect.sync(() => {this.#policyStops++;}), () => this.#policyGate.withPermit(
      Effect.gen({self: this}, function* () {
        const saved = yield* Effect.exit(io(() => this.#copies.selectedContribution(false)));
        for (const {fiber} of this.#selected.values()) yield* Fiber.interrupt(fiber);
        if (Exit.isFailure(saved)) {
          yield* this.#network.pauseEffect();
          return yield* new ArchiveError({cause: saved.cause,
            message: "Automatic contribution could not be disabled durably. It may resume after restart; retry pausing."});
        }
        return yield* this.#maintain(mode, operation);
      })
    ), () => Effect.sync(() => {this.#policyStops--;})).pipe(Effect.uninterruptible);
  });
  readonly stopFileEffect = Effect.fn("ArticleArchive.stopFile")(function* (this: ArticleArchive, hash: string) {
    this.#admissionEpoch++;
    return yield* this.#policyGate.withPermit(Effect.gen({self: this}, function* () {
      const selected = yield* this.#summaryEffect(hash);
      if (!selected) return yield* rejected("This saved copy was removed.");
      const automatic = this.#selected.get(selected.blobHash);
      if (automatic) yield* Fiber.interrupt(automatic.fiber);
      yield* this.#mutateCopy(selected.contentHash, Effect.gen({self: this}, function* () {
        yield* this.#network.disableEffect(selected.blobHash);
        yield* io(() => this.#copies.releaseFromMesh(selected.blobHash));
        yield* this.#discardShareEffect(selected);
      }));
    })).pipe(Effect.uninterruptible);
  });
  readonly readEffect = Effect.fn("ArticleArchive.read")(function* (
    this: ArticleArchive,
    hash: string,
  ) {
    const record = yield* this.recordEffect(hash);
    const inspected = yield* this.#inspectEffect(record.article);
    return {
      article: { ...record.article, content: inspected.content },
      shared: record.shared,
      retained: record.meshRetained === true,
      servingOff: yield* io(() => this.#contributions.disabled(record.blobHash).catch(() => null)),
      contentHash: record.contentHash,
      copyId: record.id ?? record.blobHash,
      rating: yield* io(() => this.#votes.summarize(record.contentHash)),
    };
  });
  readonly rateEffect = Effect.fn("ArticleArchive.rate")(function* (
    this: ArticleArchive,
    hash: string,
    value: number,
  ) {
    if (value !== 1 && value !== -1)
      return yield* rejected("Choose a valid rating.");
    const record = yield* this.recordEffect(hash);
    if (!record.shared)
      return yield* rejected("Only reader-facing copies can be rated.");
    const vote = yield* this.#network.publishVoteEffect({
      urlHash: record.urlHash,
      contentHash: record.contentHash,
      value,
    });
    yield* io(() => this.#votes.ingest([vote]));
    return yield* io(() => this.#votes.summarize(record.contentHash));
  });
  readonly ratingsEffect = Effect.fn("ArticleArchive.ratings")(function* (
    this: ArticleArchive,
    hash: string,
  ) {
    const record = yield* this.recordEffect(hash);
    let warning: string | undefined;
    if (record.shared) {
      const votes = yield* this.#network.queryVotesEffect([
        { urlHash: record.urlHash, contentHash: record.contentHash },
      ]);
      yield* io(() => this.#votes.ingest(votes.records));
      warning = votes.warning;
    }
    return {...(yield* io(() => this.#votes.summarize(record.contentHash))), ...(warning ? {warning} : {})};
  });
  readonly libraryEffect = Effect.fn("ArticleArchive.library")(function* (
    this: ArticleArchive,
    rawUrl?: string,
  ) {
    const url = rawUrl === undefined ? undefined : yield* Effect.try({try: () => normalizeUrl(rawUrl), catch: failure});
    const copies = yield* io(() => this.#copies.listSummaries(url));
    const retained = url === undefined ? yield* io(() => this.#contributions.list()) : [];
    const knownFiles = new Set(copies.map(record => record.blobHash));
    return [
      ...retained.filter(record => !knownFiles.has(record.blobHash)).map(record => ({
        id: record.blobHash, contentHash: record.blobHash, url: "", title: `Retained contribution · ${record.blobHash.slice(0, 8)}`,
        capturedAt: 0, shared: true, pendingShare: false, source: "mesh",
      })),
      ...copies.map(record => ({...record, source: "article"})),
    ].filter(record => url === undefined || record.url === url).map(({id, contentHash, url, title, capturedAt, shared, pendingShare, source}) => ({
      id, contentHash, url, title, capturedAt, shared, pendingShare, source,
    })).sort((a, b) => b.capturedAt - a.capturedAt);
  });
  readonly removeEffect = Effect.fn("ArticleArchive.remove")(function* (
    this: ArticleArchive,
    hash: string,
    source: string,
  ) {
    if (source === "mesh")
      return yield* this.#maintain("clear", Effect.gen({self: this}, function* () {
        const records = yield* io(() => this.#contributions.list());
        if (!records.some(record => record.blobHash === hash)) return;
        if ((yield* io(() => this.#copies.listSummaries())).some(record => record.blobHash === hash))
          return yield* rejected("Remove this contribution through its saved article.");
        yield* this.#network.forgetEffect(hash).pipe(Effect.mapError(cleanupFailure));
      }));
    const copies = yield* io(() => this.#copies.listSummaries());
    const copy = yield* this.#summaryEffect(hash);
    if (!copy) return;
    return yield* this.#mutateCopy(copy.contentHash, Effect.gen({self: this}, function* () {
      if (!copies.some(record => record.id !== copy.id && record.blobHash === copy.blobHash))
        yield* this.#network.forgetEffect(copy.blobHash).pipe(Effect.mapError(cleanupFailure));
      yield* this.#discardShareEffect(copy);
      return yield* io(() => this.#copies.deleteRecord(copy.id));
    }));
  });

  readonly clearEffect = Effect.fn("ArticleArchive.clear")(function* (
    this: ArticleArchive,
  ) {
    return yield* this.#stopContributions("clear", Effect.gen({self: this}, function* () {
      yield* this.#network.clearPinsEffect().pipe(Effect.mapError(cleanupFailure));
      yield* io(() => this.#receipts.clear());
      yield* io(() => this.#copies.clear());
    }));
  });
  readonly pauseEffect = Effect.fn("ArticleArchive.pause")(function* (
    this: ArticleArchive,
  ) {
    return yield* this.#stopContributions("pause", this.#network.pauseEffect());
  });
  readonly resetContributionsEffect = Effect.fn("ArticleArchive.resetContributions")(function* (this: ArticleArchive) {
    return yield* this.#stopContributions("reset", Effect.gen({self: this}, function*() {
      yield* this.#network.resetPinsEffect();
      yield* io(() => this.#copies.resetContributions());
      yield* io(() => this.#receipts.clear());
    }));
  });
}
