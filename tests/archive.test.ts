import { BoundaryError } from '../src/domain/errors.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Deferred, Effect } from 'effect';
import { indexedDB } from 'fake-indexeddb';
import { JSDOM } from 'jsdom';
import type {
  Article,
  ArticleCopy,
  ArticleNetwork,
  Inspection,
  Listing
} from '../src/domain/types.ts';
import { ArticleArchive } from '../src/application/archive.ts';
import { LocalVault, ShareReceipts } from '../src/storage/indexeddb.ts';
import { CatalogLedger } from '../src/storage/catalog.ts';
import { VoteLedger } from '../src/storage/votes.ts';
import { encodeArticle } from '../src/domain/article.ts';
import { CID } from 'multiformats/cid';
import { create as createDigest } from 'multiformats/hashes/digest';
import { PUBLIC_BOOTSTRAP_ROUTES } from '../src/domain/routes.ts';
import { inspectArticle } from '../src/extraction/inspect.ts';

globalThis.document = new JSDOM('<!doctype html>').window.document;
const article = (title: string): Article => ({
  url: "https://example.org/article",
  title,
  byline: 'Fixture author',
  content: `<p>${'A complete synthetic article explains the observations and evidence clearly. '.repeat(30)}</p>`,
  capturedAt: Date.now() - 90 * 86400000
});
const encode = (input: Article) =>
  Effect.tryPromise(() => encodeArticle(input));
const cidFor = (copy: ArticleCopy) => CID.createV1(0x55, createDigest(0x12, Uint8Array.from(Buffer.from(copy.blobHash, 'hex')))).toString();
const routes = [`${PUBLIC_BOOTSTRAP_ROUTES[0]}/p2p-circuit/webrtc/p2p/QmNnooDu7bfjPFoTZYxMNLWUQJyrVwtbZg5gBMjTezGAJN`];
function listingFor(copy: ArticleCopy): Listing {
  return {
    id: copy.blobHash,
    pubkey: '2'.repeat(64),
    createdAt: Date.now(),
    url: copy.article.url,
    title: copy.article.title,
    byline: copy.article.byline,
    capturedAt: copy.article.capturedAt,
    urlHash: copy.urlHash,
    contentHash: copy.contentHash,
    blobHash: copy.blobHash,
    size: copy.size,
    cid: cidFor(copy), routes
  };
}
function fixture(
  options: {
    maxWriterRecords?: number;
    inspect?: (article: Article) => Promise<Inspection> | Inspection;
    pinEffect?: ArticleNetwork['pinEffect'];
    pauseEffect?: ArticleNetwork['pauseEffect'];
    clearPinsEffect?: ArticleNetwork['clearPinsEffect'];
    resetPinsEffect?: ArticleNetwork['resetPinsEffect'];
    forgetEffect?: ArticleNetwork['forgetEffect'];
    queryGate?: Deferred.Deferred<void>;
    queryStarted?: Deferred.Deferred<void>;
  } = {}
) {
  const calls: string[] = [];
  const retained = new Map<string, {blobHash: string; size: number}>();
  const disabled = new Set<string>();
  const controls = {
    listings: [] as Listing[],
    files: new Map<string, ArticleCopy>(),
    failListing: false,
    failCatalog: false,
    failVotes: false,
    listingWarning: undefined as string | undefined,
    votesWarning: undefined as string | undefined,
    queriedUrls: [] as (string | undefined)[],
    reads: [] as Listing[],
    readRoutes: [] as (readonly string[] | undefined)[],
    forgotten: [] as string[],
    failForget: false,
    failDisable: false
  };
  const network: ArticleNetwork = {
    disableEffect: hash => Effect.suspend(() => {
      disabled.add(hash);
      if (controls.failDisable) return Effect.fail(BoundaryError.from(new Error('Could not confirm file stopped')));
      retained.delete(hash);
      return Effect.void;
    }),
    pauseEffect: options.pauseEffect ?? (() => Effect.sync(() => {calls.push('pause');})),
    forgetEffect: options.forgetEffect ?? (hash => Effect.suspend(() => {
      controls.forgotten.push(hash);
      if (controls.failForget) return Effect.fail(BoundaryError.from(new Error("Pin removal failed")));
      retained.delete(hash);
      return Effect.void;
    })),
    resetPinsEffect: options.resetPinsEffect ?? (() => Effect.sync(() => {calls.push('reset'); retained.clear();})),
    clearPinsEffect: options.clearPinsEffect ?? (() => Effect.sync(() => {retained.clear();})),
    pinEffect:
      options.pinEffect ??
      ((copy, intent = 'explicit') =>
        Effect.sync(() => {
          calls.push('pin');
          if (intent === 'automatic' && disabled.has(copy.blobHash)) throw BoundaryError.from(new Error('File is OFF'));
          if (intent === 'explicit') disabled.delete(copy.blobHash);
          retained.set(copy.blobHash, {blobHash: copy.blobHash, size: copy.size});
          return {
            cid: cidFor(copy),
            blobHash: copy.blobHash,
            size: copy.size, routes
          };
        })),
    publishListingEffect: (copy) =>
      Effect.gen(function* () {
        calls.push('listing');
        if (controls.failListing)
          return yield* Effect.fail(
            BoundaryError.from(new Error('Rejected listing'))
          );
        return { ...listingFor(copy), warning: controls.listingWarning };
      }),
    queryListingsEffect: (url) =>
      Effect.gen(function* () {
        calls.push('query');
        controls.queriedUrls.push(url);
        if (options.queryStarted)
          yield* Deferred.succeed(options.queryStarted, undefined);
        if (options.queryGate) yield* Deferred.await(options.queryGate);
        return {records: controls.listings};
      }),
    readArticleEffect: (listing, { budget, routes } = {}) =>
      Effect.gen(function* () {
        calls.push(`read:${listing.contentHash}`);
        controls.reads.push(listing);
        controls.readRoutes.push(routes);
        const copy = controls.files.get(listing.blobHash) ?? controls.files.get(listing.contentHash);
        if (!copy)
          return yield* Effect.fail(BoundaryError.from(new Error('Missing')));
        if (copy.blobHash !== listing.blobHash || copy.article.title !== listing.title)
          return yield* BoundaryError.from(new Error('Listing does not match file'));
        if (budget) budget.remainingBytes -= copy.size;
        return copy;
      }),
    queryVotesEffect: () =>
      Effect.gen(function* () {
        calls.push('votes');
        if (controls.failVotes)
          return yield* Effect.fail(
            BoundaryError.from(new Error('Relay unavailable'))
          );
        return {records: [], warning: controls.votesWarning};
      }),
    publishVoteEffect: () =>
      Effect.fail(BoundaryError.from(new Error('Unexpected fixture vote')))
  };
  const database = () => ({ name: crypto.randomUUID(), indexedDB });
  const writer = new LocalVault({
    ...database(),
    retainedFiles: () => Promise.resolve([...retained.keys()]),
    maxRecords: options.maxWriterRecords
  });
  const reader = writer;
  const receipts = new ShareReceipts(database());
  const catalog = new CatalogLedger(database());
  const archive = new ArticleArchive({
    network,
    contributions: {disabled: hash => Promise.resolve(disabled.has(hash)), list: () => Promise.resolve([...retained.values()])},
    copies: writer,
    receipts,
    catalog: {
      ingest: (listings) =>
        controls.failCatalog
          ? Promise.reject(new Error('Local catalog write failed'))
          : catalog.ingest(listings),
      list: () => catalog.list()
    },
    votes: new VoteLedger(database()),
    inspect: options.inspect ?? inspectArticle
  });
  return { archive, controls, calls, writer, reader, receipts, retained, disabled };
}

await test('private cache never calls the network and remains readable beyond24h', () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { archive, calls } = fixture();
      const result = yield* archive.saveEffect(article('private'));
      assert.deepEqual(calls, []);
      assert.equal(
        (yield* archive.readEffect(result.contentHash)).article.title,
        'private'
      );
      assert.deepEqual(yield* archive.localCatalogEffect(article("fixture").url), []);
      assert.equal((yield* archive.libraryEffect())[0]?.shared, false);
    })
  ));

await test('saved copies are newest first in one archive and remain scoped to the current URL', () =>
  Effect.runPromise(Effect.gen(function* () {
    const { archive, writer, reader } = fixture();
    const capturedAt = Date.now() - 86400000;
    const records = [
      { title: 'oldest writer', capturedAt, store: writer, source: 'writer' },
      { title: 'older reader', capturedAt: capturedAt + 1000, store: reader, source: 'reader' },
      { title: 'newer writer', capturedAt: capturedAt + 2000, store: writer, source: 'writer' },
      { title: 'newest reader', capturedAt: capturedAt + 3000, store: reader, source: 'reader' },
    ];
    const expected = [];
    for (const record of records) {
      const copy = yield* encode({ ...article(record.title), capturedAt: record.capturedAt });
      yield* Effect.promise(() => record.store.saveRecord(copy));
      expected.unshift({ title: record.title, contentHash: copy.contentHash, source: 'article' });
    }
    const foreign = yield* encode({ ...article('other page'), url: 'https://example.org/other', capturedAt: capturedAt + 4000 });
    yield* Effect.promise(() => reader.saveRecord(foreign));
    const copies = yield* archive.libraryEffect(`${article('fixture').url}?utm_source=fixture#section`);
    assert.deepEqual(copies.map(({ title, contentHash, source }) => ({ title, contentHash, source })), expected);
    assert.deepEqual((yield* archive.libraryEffect()).map(copy => copy.title), ['other page', ...expected.map(copy => copy.title)]);
  })));

await test('a damaged article stays manageable without being accepted for reading or contribution', () =>
  Effect.runPromise(Effect.gen(function* () {
    const {archive, writer, controls, calls} = fixture();
    const saved = yield* archive.saveEffect(article('damaged saved copy'));
    const original = yield* Effect.promise(() => writer.getRecord(saved.copyId ?? saved.contentHash));
    assert.ok(original);
    yield* Effect.promise(() => writer.store.update(records => records.map(record => {
      if (record.contentHash !== saved.contentHash) return record;
      const bytes = record.bytes.slice();
      bytes[0] = (bytes[0] ?? 0) ^ 1;
      return {...record, bytes};
    })));
    const listed = yield* archive.libraryEffect(original.article.url);
    assert.deepEqual(listed.map(copy => copy.title), ['damaged saved copy']);
    assert.equal('article' in (listed[0] ?? {}), false);
    assert.equal('bytes' in (listed[0] ?? {}), false);
    yield* Effect.promise(async () => {
      await assert.rejects(Effect.runPromise(archive.readEffect(saved.contentHash)), /hash/);
      await assert.rejects(Effect.runPromise(archive.contributeEffect(saved.contentHash)), /hash/);
    });
    assert.deepEqual(calls, [], 'Metadata listing does not authorize a public pin or publication');
    yield* archive.removeEffect(saved.contentHash, 'writer');
    assert.deepEqual(controls.forgotten, [original.blobHash]);
    assert.deepEqual(yield* archive.libraryEffect(), []);
  })));

await test('share saves locally, protects a failed listing and refreshes live routes on retry without duplicating the local pin', () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { archive, controls, calls, receipts } = fixture();
      controls.failListing = true;
      const result = yield* archive.saveEffect(article('pending'), {
        share: true
      });
      assert.ok(result.shareError);
      assert.match(result.shareError, /Rejected/);
      assert.equal(result.pinned, true);
      const receipt = yield* Effect.promise(() => receipts.get(result.contentHash));
      assert.equal(receipt?.pinned, true);
      assert.equal(receipt?.cid, result.cid);
      assert.deepEqual(calls, ['pin', 'listing']);
      assert.equal((yield* archive.libraryEffect())[0]?.pendingShare, true);
      assert.equal(
        (yield* archive.readEffect(result.contentHash)).article.title,
        'pending'
      );
      controls.failListing = false;
      assert.equal(
        (yield* archive.contributeEffect(result.contentHash)).shared,
        true
      );
      assert.deepEqual(calls, ['pin', 'listing', 'pin', 'listing']);
      assert.equal((yield* archive.libraryEffect())[0]?.pendingShare, false);
      assert.equal((yield* archive.localCatalogEffect(article("fixture").url)).length, 1);
    })
  ));

await test('ineligible article stays private and never uploads or enters Popular', () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { archive, calls } = fixture();
      const result = yield* archive.saveEffect(
        { ...article('teaser'), content: '<p>Short teaser</p>' },
        { share: true }
      );
      assert.ok(result.validationError);
      assert.deepEqual(calls, []);
      assert.deepEqual(yield* archive.localCatalogEffect(article("fixture").url), []);
      assert.equal(
        (yield* archive.readEffect(result.contentHash)).article.content,
        '<p>Short teaser</p>'
      );
    })
  ));

await test('discovery exposes only verified downloaded survivors alongside private files in one archive', () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { archive, controls, calls } = fixture();
      yield* archive.saveEffect(article('private'));
      const complete = yield* encode(article('complete'));
      const short = yield* encode({
        ...article('short'),
        content: '<p>Teaser</p>'
      });
      const missing = yield* encode(article('missing'));
      controls.listings = [complete, short, missing].map(listingFor);
      controls.files.set(complete.contentHash, complete);
      controls.files.set(short.contentHash, short);
      const { entries } = yield* archive.browseEffect(article("fixture").url);
      assert.deepEqual(
        entries.map((entry) => entry.title),
        ['complete']
      );
      assert.ok(
        calls.includes(`read:${short.contentHash}`),
        'Short body must actually reach validation'
      );
      assert.ok(
        calls.includes(`read:${missing.contentHash}`),
        'Unavailable body must actually be attempted'
      );
      const first = entries[0];
      assert.ok(first);
      assert.equal(Object.hasOwn(first, 'article'), false);
      assert.equal(Object.hasOwn(first, 'bytes'), false);
      const library = yield* archive.libraryEffect();
      assert.equal(library.length, 2);
      assert.equal(
        library.find((entry) => entry.title === 'private')?.source,
        'article'
      );
      assert.equal(
        library.find((entry) => entry.title === 'complete')?.source,
        'article'
      );
    })
  ));

await test('rating refresh failure retains validated copies and reports the incomplete refresh', () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { archive, controls } = fixture();
      const copy = yield* encode(article('available'));
      controls.listings = [listingFor(copy)];
      controls.files.set(copy.contentHash, copy);
      controls.failVotes = true;
      const result = yield* archive.browseEffect(article("fixture").url);
      assert.equal(result.entries.length, 1);
      assert.match(result.warning, /ratings/);
      yield* archive.saveEffect(article('available'));
      assert.equal(
        (yield* archive.readEffect(copy.contentHash)).shared,
        true,
        'Private copy must not hide a shared reader copy'
      );
    })
  ));

await test('delayed share inspection protects the pending copy from contributor eviction', () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const inspectionStarted = Deferred.makeUnsafe<void>();
      const inspectionGate = Deferred.makeUnsafe<void>();
      let inspections = 0;
      const { archive, calls } = fixture({
        maxWriterRecords: 1,
        inspect: (input) =>
          Effect.runPromise(
            Effect.gen(function* () {
              if (input.title === 'protected' && ++inspections === 2) {
                yield* Deferred.succeed(inspectionStarted, undefined);
                yield* Deferred.await(inspectionGate);
              }
              return inspectArticle(input);
            })
          )
      });
      const sharing = Effect.runPromise(
        archive.saveEffect(article('protected'), { share: true })
      );
      yield* Deferred.await(inspectionStarted);
      yield* Effect.gen(function* () {
        const [record] = yield* archive.libraryEffect();
        assert.ok(record);
        assert.equal(record.pendingShare, true);
        assert.deepEqual(calls, [], 'Inspection precedes pinning');
        yield* Effect.promise(() =>
          assert.rejects(
            Effect.runPromise(archive.saveEffect(article('other'))),
            /archive is full/i
          )
        );
        assert.deepEqual(
          (yield* archive.libraryEffect()).map((record) => record.title),
          ['protected']
        );
      }).pipe(Effect.ensuring(Deferred.succeed(inspectionGate, undefined)));
      const result = yield* Effect.promise(() => sharing);
      assert.equal(result.shared, true);
      assert.deepEqual(calls, ['pin', 'listing']);
      assert.equal((yield* archive.libraryEffect())[0]?.pendingShare, false);
    })
  ));

await test('local catalog failure after publication reports accepted sharing and retains recoverable state', () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { archive, controls, calls, writer, receipts } = fixture();
      controls.failCatalog = true;
      const result = yield* archive.saveEffect(article('accepted'), {
        share: true
      });
      assert.equal(result.shared, true);
      assert.equal(result.localSaved, true);
      assert.ok(result.warning);
      assert.match(result.warning, /shared publicly/i);
      assert.equal(result.shareError, undefined);
      assert.deepEqual(calls, ['pin', 'listing']);
      const record = yield* Effect.promise(() =>
        writer.getRecord(result.copyId ?? result.contentHash)
      );
      assert.ok(record);
      assert.equal(record.shared, true);
      assert.equal(record.pendingShare, true);
      const receipt = yield* Effect.promise(() =>
        receipts.get(result.contentHash)
      );
      assert.ok(receipt);
      assert.equal(receipt.pinned, true);
      assert.equal(receipt.blobHash, record.blobHash);
      controls.failCatalog = false;
      assert.equal(
        (yield* archive.contributeEffect(result.contentHash)).shared,
        true
      );
      assert.deepEqual(calls, ['pin', 'listing', 'pin', 'listing']);
      assert.equal((yield* archive.libraryEffect())[0]?.pendingShare, false);
      assert.equal(
        yield* Effect.promise(() => receipts.get(result.contentHash)),
        null
      );
    })
  ));

await test('interruption leaves a recoverable pending copy and releases the sharing guard', () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const uploading = Deferred.makeUnsafe<void>();
      const { archive, receipts } = fixture({
        pinEffect: () =>
          Deferred.succeed(uploading, undefined).pipe(
            Effect.andThen(Effect.never)
          )
      });
      const controller = new AbortController();
      const task = Effect.runPromise(
        archive.saveEffect(article('interrupted'), { share: true }),
        { signal: controller.signal }
      );
      yield* Deferred.await(uploading);
      controller.abort();
      yield* Effect.promise(() => assert.rejects(task));
      const [copy] = yield* archive.libraryEffect();
      assert.ok(copy);
      assert.equal(copy.pendingShare, true);
      const receipt = yield* Effect.promise(() =>
        receipts.get(copy.contentHash)
      );
      assert.ok(receipt);
      assert.equal(receipt.pinned, false);
      yield* archive.discardShareEffect(copy.contentHash);
      assert.equal(
        (yield* archive.libraryEffect())[0]?.pendingShare,
        false,
        'Cancel sharing proves the active guard was released'
      );
      assert.equal(
        yield* Effect.promise(() => receipts.get(copy.contentHash)),
        null
      );
    })
  ));

await test('concurrent browsing shares one discovery and permits a later explicit refresh', () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const queryStarted = Deferred.makeUnsafe<void>();
      const queryGate = Deferred.makeUnsafe<void>();
      const { archive, calls } = fixture({ queryStarted, queryGate });
      const first = Effect.runPromise(archive.browseEffect(article("fixture").url));
      const second = Effect.runPromise(archive.browseEffect(`${article("fixture").url}?utm_source=test#section`));
      yield* Deferred.await(queryStarted);
      yield* Deferred.succeed(queryGate, undefined);
      assert.deepEqual(
        yield* Effect.promise(() => first),
        yield* Effect.promise(() => second)
      );
      assert.equal(calls.filter((call) => call === 'query').length, 1);
      yield* archive.browseEffect(article("fixture").url);
      assert.equal(calls.filter((call) => call === 'query').length, 2);
    })
  ));

await test('unverified snapshot claims and mislabeled blobs cannot suppress valid alternatives', () =>
  Effect.runPromise(Effect.gen(function* () {
    for (const field of ['blobHash', 'title'] as const) {
      const {archive, controls} = fixture();
      const copy = yield* encode(article('legitimate'));
      const valid = listingFor(copy);
      const poison = {...valid, id:'a'.repeat(64), pubkey:'3'.repeat(64), createdAt:valid.createdAt+1000,
        [field]:field === 'blobHash' ? '0'.repeat(64) : 'Forged title'};
      controls.listings = [poison, valid];
      controls.files.set(copy.contentHash, copy);
      const result = yield* archive.browseEffect(article("fixture").url);
      assert.deepEqual(result.entries.map(entry=>entry.title), ['legitimate']);
      assert.equal(controls.reads.length, 2);
    }
  })));

await test('current URL discovery bounds attempts and limits each signing key', () =>
  Effect.runPromise(Effect.gen(function* () {
    const {archive, controls} = fixture();
    for (let index=0; index<40; index++) {
      const copy = yield* encode({...article(`candidate-${index}`),
        url:article('fixture').url});
      controls.files.set(copy.contentHash, copy);
      controls.listings.push({...listingFor(copy), pubkey:index<20 ? '2'.repeat(64) : index.toString(16).padStart(64,'0')});
    }
    yield* archive.browseEffect(article("fixture").url);
    assert.equal(controls.reads.length, 20);
    assert.ok(controls.reads.filter(entry=>entry.pubkey==='2'.repeat(64)).length <= 4);
    assert.ok(controls.reads.some(entry=>entry.pubkey!=='2'.repeat(64)));
  })));

await test('identical file claims share one download and retain earliest listing age', () =>
  Effect.runPromise(Effect.gen(function* () {
    const {archive, controls} = fixture();
    const copy = yield* encode(article('same-snapshot'));
    const valid = listingFor(copy);
    controls.listings = [valid, {...valid,id:'b'.repeat(64),pubkey:'3'.repeat(64),createdAt:valid.createdAt-1000}];
    controls.files.set(copy.contentHash, copy);
    const result = yield* archive.browseEffect(article("fixture").url);
    assert.equal(result.entries.length,1);
    assert.equal(controls.reads.length,1,'Identical file/metadata bindings need one download');
    assert.equal(result.entries[0]?.listedAt, valid.createdAt-1000);
  })));

await test('different verified files with one snapshot merge without boosting reputation', () =>
  Effect.runPromise(Effect.gen(function* () {
    const {archive, controls, reader} = fixture();
    const newer = yield* encode(article('snapshot'));
    const older = yield* encode({...newer.article, capturedAt:newer.article.capturedAt-1000});
    const recent = listingFor(newer);
    const earlier = {...listingFor(older),pubkey:'3'.repeat(64),createdAt:recent.createdAt-1000};
    controls.listings = [recent,earlier];
    controls.files.set(newer.blobHash,newer);
    controls.files.set(older.blobHash,older);
    const result = yield* archive.browseEffect(article("fixture").url);
    assert.equal(controls.reads.length,2);
    assert.equal(result.entries.length,1);
    assert.equal(result.entries[0]?.listedAt,earlier.createdAt);
    assert.equal((yield* Effect.promise(()=>reader.listRecords())).length,2, 'Both exact files remain saved while reputation groups once');
  })));

await test("reposting someone else's exact file claims cannot spend their publisher allowance", () =>
  Effect.runPromise(Effect.gen(function* () {
    const {archive, controls} = fixture();
    for(let index=0;index<8;index++) {
      const copy = yield* encode(article(`reposted-${index}`));
      const original = {...listingFor(copy),pubkey:(index+10).toString(16).padStart(64,'0')};
      controls.files.set(copy.blobHash,copy);
      controls.listings.push({...original,id:(index+20).toString(16).padStart(64,'0'),pubkey:'2'.repeat(64),createdAt:original.createdAt+1000},original);
    }
    const result = yield* archive.browseEffect(article("fixture").url);
    assert.equal(result.entries.length,8);
    assert.equal(controls.reads.length,8);
    assert.equal(controls.reads.filter(entry=>entry.pubkey==='2'.repeat(64)).length,4);
  })));

await test('current URL discovery rejects foreign relay and cached listings before downloading', () =>
  Effect.runPromise(Effect.gen(function* () {
    const {archive, controls} = fixture();
    const matching = yield* encode(article('current'));
    const foreign = yield* encode({...article('foreign'),url:'https://example.org/other'});
    controls.listings = [listingFor(matching),listingFor(foreign)];
    controls.files.set(matching.blobHash,matching);
    controls.files.set(foreign.blobHash,foreign);
    yield* archive.saveEffect(foreign.article,{share:true});
    const found = yield* archive.browseEffect(`${matching.article.url}?utm_source=fixture#section`);
    assert.deepEqual(found.entries.map(entry=>entry.title),['current']);
    assert.deepEqual(controls.queriedUrls,[matching.article.url]);
    assert.deepEqual(controls.reads.map(entry=>entry.url),[matching.article.url]);
    assert.deepEqual((yield* archive.localCatalogEffect(matching.article.url)).map(entry=>entry.title),['current']);
    assert.deepEqual((yield* archive.libraryEffect(matching.article.url)).map(entry=>entry.title),['current']);
    assert.equal((yield* archive.libraryEffect()).length,2);
    assert.deepEqual((yield* archive.localCatalogEffect(foreign.article.url)).map(entry=>entry.title),['foreign']);
  })));

await test('concurrent lookups for different URLs never share results or pending discovery', () =>
  Effect.runPromise(Effect.gen(function* () {
    const queryStarted=Deferred.makeUnsafe<void>();
    const queryGate=Deferred.makeUnsafe<void>();
    const {archive,controls}=fixture({queryStarted,queryGate});
    const a=yield* encode(article('a'));
    const b=yield* encode({...article('b'),url:'https://example.org/b'});
    controls.listings=[listingFor(a),listingFor(b)];
    controls.files.set(a.blobHash,a);
    controls.files.set(b.blobHash,b);
    const first=Effect.runPromise(archive.browseEffect(a.article.url));
    yield* Deferred.await(queryStarted);
    const second=Effect.runPromise(archive.browseEffect(b.article.url));
    yield* Deferred.succeed(queryGate,undefined);
    const resultA=yield* Effect.promise(()=>first);
    const resultB=yield* Effect.promise(()=>second);
    assert.deepEqual(resultA.entries.map(entry=>entry.url),[a.article.url]);
    assert.deepEqual(resultB.entries.map(entry=>entry.url),[b.article.url]);
    assert.deepEqual(controls.queriedUrls.sort(),[a.article.url,b.article.url].sort());
  })));

await test('at most two distinct URL discoveries run concurrently and cancellation releases capacity', () =>
  Effect.runPromise(Effect.gen(function* () {
    const queryStarted=Deferred.makeUnsafe<void>();
    const queryGate=Deferred.makeUnsafe<void>();
    const {archive,controls}=fixture({queryStarted,queryGate});
    const controller=new AbortController();
    const first=Effect.runPromise(archive.browseEffect('https://example.org/a'),{signal:controller.signal});
    const canceled=first.catch(()=>undefined);
    yield* Deferred.await(queryStarted);
    const second=Effect.runPromise(archive.browseEffect('https://example.org/b'));
    yield* Effect.promise(async()=>{
      await assert.rejects(Effect.runPromise(archive.browseEffect('https://example.org/c')),/Wait for an article search/);
    });
    assert.equal(controls.queriedUrls.length,2);
    controller.abort();
    yield* Effect.promise(()=>canceled);
    const third=Effect.runPromise(archive.browseEffect('https://example.org/c'));
    yield* Deferred.succeed(queryGate,undefined);
    yield* Effect.promise(()=>second);
    yield* Effect.promise(()=>third);
    assert.deepEqual(controls.queriedUrls,['https://example.org/a','https://example.org/b','https://example.org/c']);
  })));

await test('explicit sharing pins the exact private saved snapshot before announcing and rejects ineligible bodies', () =>
  Effect.runPromise(Effect.gen(function* () {
    const pinned: ArticleCopy[] = [];
    const { archive, calls } = fixture({ pinEffect: copy => Effect.sync(() => {
      pinned.push(copy);
      return { cid: cidFor(copy), blobHash: copy.blobHash, size: copy.size, routes };
    }) });
    const saved = yield* archive.saveEffect(article('private-mirror'));
    const original = yield* archive.recordEffect(saved.contentHash);
    const result = yield* archive.contributeEffect(saved.contentHash);
    assert.equal(result.shared, true);
    assert.equal(result.cid, cidFor(original));
    assert.deepEqual(pinned[0]?.bytes, original.bytes);
    assert.equal((yield* archive.libraryEffect())[0]?.shared, true);
    assert.deepEqual(calls, ['listing']);
    const short = yield* archive.saveEffect({ ...article('teaser-mirror'), content: '<p>Short</p>' });
    const rejected = yield* archive.contributeEffect(short.contentHash);
    assert.equal(rejected.shared, false);
    assert.match(rejected.validationError || '', /too short/);
    assert.equal(pinned.length, 1);
  })));

await test('contribution retries retain the pending file when the reader has another encoding of the same snapshot', () =>
  Effect.runPromise(Effect.gen(function* () {
    const pinned: ArticleCopy[] = [];
    const { archive, controls, writer, reader, receipts } = fixture({ pinEffect: copy => Effect.sync(() => {
      pinned.push(copy);
      return { cid: cidFor(copy), blobHash: copy.blobHash, size: copy.size, routes };
    }) });
    controls.failListing = true;
    const pending = yield* archive.saveEffect(article('pending exact file'), { share: true });
    const retained = yield* Effect.promise(() => writer.getRecord(pending.copyId ?? pending.contentHash));
    assert.ok(retained);
    const downloaded = yield* encode({ ...retained.article, capturedAt: retained.article.capturedAt + 1000 });
    assert.equal(downloaded.contentHash, retained.contentHash);
    assert.notEqual(downloaded.blobHash, retained.blobHash);
    yield* Effect.promise(() => reader.saveRecord(downloaded, { shared: true }));
    controls.failListing = false;
    const result = yield* archive.contributeEffect(pending.contentHash);
    assert.equal(result.shared, true);
    assert.equal(result.cid, cidFor(retained));
    assert.deepEqual(pinned.map(copy => copy.blobHash), [retained.blobHash, retained.blobHash]);
    assert.equal(yield* Effect.promise(() => receipts.get(pending.contentHash)), null);
    assert.equal((yield* Effect.promise(() => reader.getRecord(downloaded.blobHash)))?.blobHash, downloaded.blobHash);
  })));

await test('a relay replication warning retains accepted sharing and its verified CID', () =>
  Effect.runPromise(Effect.gen(function* () {
    const { archive, controls } = fixture();
    controls.listingWarning = 'One relay did not accept this listing.';
    const result = yield* archive.saveEffect(article('partial-replication'), { share: true });
    assert.equal(result.shared, true);
    assert.equal(result.pinned, true);
    assert.ok(result.cid);
    assert.match(result.warning || '', /One relay/);
    assert.equal(result.shareError, undefined);
  })));

await test('pause belongs to the archive and preserves private copies and unfinished share receipts', () =>
  Effect.runPromise(Effect.gen(function* () {
    const { archive, controls, calls, receipts } = fixture();
    const privateCopy = yield* archive.saveEffect(article('private during pause'));
    controls.failListing = true;
    const pending = yield* archive.saveEffect(article('pending during pause'), {share: true});
    const before = yield* Effect.promise(() => receipts.get(pending.contentHash));
    yield* archive.pauseEffect();
    assert.deepEqual(calls, ['pin', 'listing', 'pause']);
    assert.equal((yield* archive.readEffect(privateCopy.contentHash)).shared, false);
    assert.deepEqual(yield* Effect.promise(() => receipts.get(pending.contentHash)), before);
    assert.equal((yield* archive.libraryEffect()).find(copy => copy.contentHash === pending.contentHash)?.pendingShare, true);
  })));

await test('pause and sharing cannot overlap, and pause failures release the archive guard', () =>
  Effect.runPromise(Effect.gen(function* () {
    const pinStarted = Deferred.makeUnsafe<void>();
    const pinGate = Deferred.makeUnsafe<void>();
    const pauseStarted = Deferred.makeUnsafe<void>();
    const pauseGate = Deferred.makeUnsafe<void>();
    let pauses = 0;
    const { archive } = fixture({
      pinEffect: copy => Effect.gen(function* () {
        yield* Deferred.succeed(pinStarted, undefined);
        yield* Deferred.await(pinGate);
        return {cid: cidFor(copy), blobHash: copy.blobHash, size: copy.size, routes};
      }),
      pauseEffect: () => Effect.gen(function* () {
        if (++pauses === 1) {
          yield* Deferred.succeed(pauseStarted, undefined);
          yield* Deferred.await(pauseGate);
          return yield* BoundaryError.from(new Error('Pause failed'));
        }
      }),
    });
    const saved = yield* archive.saveEffect(article('ordered pause'));
    const sharing = Effect.runPromise(archive.contributeEffect(saved.contentHash));
    yield* Deferred.await(pinStarted);
    yield* Effect.promise(() => assert.rejects(Effect.runPromise(archive.pauseEffect()), /sharing to finish/));
    assert.equal(pauses, 0);
    yield* Deferred.succeed(pinGate, undefined);
    yield* Effect.promise(() => sharing);
    const pausing = Effect.runPromise(archive.pauseEffect()).catch((error: unknown) => error);
    yield* Deferred.await(pauseStarted);
    yield* Effect.promise(() => assert.rejects(Effect.runPromise(archive.contributeEffect(saved.contentHash)), /contribution to pause/));
    yield* Deferred.succeed(pauseGate, undefined);
    assert.match(String(yield* Effect.promise(() => pausing)), /Pause failed/);
    yield* archive.pauseEffect();
    assert.equal(pauses, 2);
    assert.equal((yield* archive.contributeEffect(saved.contentHash)).shared, true);
  })));

await test('received copies use the same bounded archive and contribution protects the selected exact file without promotion', async () => {
  const {archive, writer: copies, calls} = fixture({maxWriterRecords: 1});
  const own = await encodeArticle(article('protected private copy'));
  await copies.saveRecord(own, {pendingShare: true});
  const downloaded = await encodeArticle(article('received snapshot'));
  await assert.rejects(copies.saveRecord(downloaded, {shared: true}), /full/);
  assert.deepEqual(calls, []);
  await copies.setPending(own.blobHash, false);
  const saved = await copies.saveRecord(downloaded, {shared: true});
  assert.equal(await copies.getRecord(own.blobHash), null);
  const result = await archive.contributeEffect(saved.id).pipe(Effect.runPromise);
  assert.equal(result.shared, true);
  assert.equal((await copies.getRecord(saved.id))?.meshRetained, true);
  assert.equal((await copies.listSummaries()).length, 1);
});

await test('identical CID claims combine independent mirror routes without adding ranking entries', () =>
  Effect.runPromise(Effect.gen(function* () {
    const {archive, controls} = fixture();
    const copy = yield* encode(article('replicated snapshot'));
    const first = listingFor(copy);
    const secondRoute = `${PUBLIC_BOOTSTRAP_ROUTES[1]}/p2p-circuit/webrtc/p2p/QmNnooDu7bfjPFoTZYxMNLWUQJyrVwtbZg5gBMjTezGAJN`;
    controls.listings = [first, {...first, id: 'a'.repeat(64), pubkey: '3'.repeat(64), routes: [secondRoute]}];
    controls.files.set(copy.blobHash, copy);
    const result = yield* archive.browseEffect(copy.article.url);
    assert.equal(result.entries.length, 1);
    assert.equal(controls.reads.length, 1);
    assert.deepEqual([...(controls.readRoutes[0] ?? [])].sort(), [...first.routes, secondRoute].sort());
  })));

await test('explicit contributor removal releases its pin and preserves the saved copy if cleanup fails', () =>
  Effect.runPromise(Effect.gen(function* () {
    const {archive, controls, writer, receipts} = fixture();
    controls.failListing = true;
    const saved = yield* archive.saveEffect(article('removal'), {share: true});
    const copy = yield* archive.recordEffect(saved.contentHash);
    controls.failForget = true;
    yield* Effect.promise(() => assert.rejects(Effect.runPromise(archive.removeEffect(saved.contentHash, 'writer')), /Pin removal failed.*Options → Reset contributions/));
    assert.equal((yield* Effect.promise(() => writer.getRecord(saved.copyId ?? saved.contentHash)))?.pendingShare, true);
    assert.ok(yield* Effect.promise(() => receipts.get(saved.contentHash)));
    controls.failForget = false;
    yield* archive.removeEffect(saved.contentHash, 'writer');
    assert.deepEqual(controls.forgotten, [copy.blobHash, copy.blobHash]);
    assert.equal(yield* Effect.promise(() => writer.getRecord(saved.copyId ?? saved.contentHash)), null);
  })));

await test('clear excludes new saves, discovery and contribution until cleanup completes', () =>
  Effect.runPromise(Effect.gen(function* () {
    const started = Deferred.makeUnsafe<void>();
    const gate = Deferred.makeUnsafe<void>();
    const {archive, calls} = fixture({clearPinsEffect: () => Effect.gen(function* () {
      yield* Deferred.succeed(started, undefined);
      yield* Deferred.await(gate);
    })});
    const saved = yield* archive.saveEffect(article('clear ordering'));
    const clearing = Effect.runPromise(archive.clearEffect());
    yield* Deferred.await(started);
    yield* Effect.promise(async () => {
      await assert.rejects(Effect.runPromise(archive.contributeEffect(saved.contentHash)), /cleanup/);
      await assert.rejects(Effect.runPromise(archive.saveEffect(article('late save'))), /cleanup/);
      await assert.rejects(Effect.runPromise(archive.browseEffect(article('page').url)), /cleanup/);
    });
    assert.deepEqual(calls, [], 'Clear cannot race a pin, publication or lookup');
    yield* Deferred.succeed(gate, undefined);
    yield* Effect.promise(() => clearing);
    assert.deepEqual(yield* archive.libraryEffect(), []);
    assert.ok((yield* archive.saveEffect(article('after clear'))).contentHash);
  })));

await test('removal reserves the copy before asynchronous unpin and releases it after failure', () =>
  Effect.runPromise(Effect.gen(function* () {
    const started = Deferred.makeUnsafe<void>();
    const gate = Deferred.makeUnsafe<void>();
    const {archive, calls} = fixture({forgetEffect: () => Effect.gen(function* () {
      yield* Deferred.succeed(started, undefined);
      yield* Deferred.await(gate);
      return yield* BoundaryError.from(new Error('Unpin failed'));
    })});
    const saved = yield* archive.saveEffect(article('remove ordering'));
    const removing = Effect.runPromise(archive.removeEffect(saved.contentHash, 'writer')).catch((error: unknown) => error);
    yield* Deferred.await(started);
    yield* Effect.promise(async () => {
      await assert.rejects(Effect.runPromise(archive.contributeEffect(saved.contentHash)), /current operation/);
      await assert.rejects(Effect.runPromise(archive.discardShareEffect(saved.contentHash)), /current operation/);
      await assert.rejects(Effect.runPromise(archive.clearEffect()), /operations to finish/);
    });
    assert.deepEqual(calls, []);
    yield* Deferred.succeed(gate, undefined);
    assert.match(String(yield* Effect.promise(() => removing)), /Unpin failed/);
    assert.equal((yield* archive.readEffect(saved.contentHash)).article.title, 'remove ordering');
    assert.equal((yield* archive.contributeEffect(saved.contentHash)).shared, true);
  })));

await test('canceling a save joins its local write before allowing cleanup or contribution', async () => {
  const {archive, writer, calls} = fixture();
  const input = article('joined local save');
  const copy = await encodeArticle(input);
  const saveRecord = writer.saveRecord.bind(writer);
  const {promise: started, resolve: markStarted} = Promise.withResolvers<void>();
  const {promise: gate, resolve: release} = Promise.withResolvers<void>();
  writer.saveRecord = async (...args: Parameters<typeof saveRecord>) => {
    markStarted();
    await gate;
    return saveRecord(...args);
  };
  const controller = new AbortController();
  const saving = Effect.runPromise(archive.saveEffect(input), {signal: controller.signal});
  const canceled = assert.rejects(saving);
  try {
    await started;
    controller.abort();
    await assert.rejects(Effect.runPromise(archive.clearEffect()), /operations to finish/);
    await assert.rejects(Effect.runPromise(archive.contributeEffect(copy.contentHash)), /current operation/);
    assert.deepEqual(calls, []);
  } finally {
    release();
    await canceled;
    writer.saveRecord = saveRecord;
  }
  assert.ok(await writer.getRecord(copy.blobHash), 'The completed local write remains recoverable');
  await Effect.runPromise(archive.clearEffect());
  assert.equal(await writer.getRecord(copy.blobHash), null);
});

await test('contributed exact files remain manageable under eviction while later timestamp variants stay independent', async () => {
  const {archive, writer, controls} = fixture({maxWriterRecords: 2});
  const input = article('retained contribution');
  const saved = await Effect.runPromise(archive.saveEffect(input, {share: true}));
  const original = await writer.getRecord(saved.copyId ?? saved.contentHash);
  assert.ok(original?.meshRetained);
  await Effect.runPromise(archive.saveEffect(article('older private')));
  await Effect.runPromise(archive.saveEffect(article('newer private')));
  assert.equal((await archive.libraryEffect().pipe(Effect.runPromise)).length, 2);
  assert.ok(await writer.getRecord(saved.copyId ?? saved.contentHash));
  await Effect.runPromise(archive.saveEffect({...input, capturedAt: input.capturedAt + 1}));
  assert.equal((await writer.getRecord(saved.copyId ?? saved.contentHash))?.blobHash, original.blobHash);
  assert.equal((await writer.getRecord(saved.copyId ?? saved.contentHash))?.meshRetained, true);
  await Effect.runPromise(archive.removeEffect(saved.contentHash, 'writer'));
  assert.ok(controls.forgotten.includes(original.blobHash));
  assert.equal(await writer.getRecord(saved.copyId ?? saved.contentHash), null);
});
await test('canceling a failed listing keeps a potentially pinned copy visible until explicit removal', async () => {
  const {archive, writer, controls} = fixture({maxWriterRecords: 1});
  controls.failListing = true;
  const saved = await Effect.runPromise(archive.saveEffect(article('listing failed'), {share: true}));
  assert.ok(saved.shareError);
  await Effect.runPromise(archive.discardShareEffect(saved.contentHash));
  const record = await writer.getRecord(saved.copyId ?? saved.contentHash);
  assert.equal(record?.pendingShare, false);
  assert.equal(record?.meshRetained, true);
  await assert.rejects(Effect.runPromise(archive.saveEffect(article('next private'))), /full/);
  assert.equal((await Effect.runPromise(archive.libraryEffect())).length, 1);
  await Effect.runPromise(archive.removeEffect(saved.contentHash, 'writer'));
  await Effect.runPromise(archive.saveEffect(article('next private')));
});

await test('Manage exposes orphaned contributions for explicit removal without changing private copies', async () => {
  const {archive, writer, reader, retained, controls, calls} = fixture();
  const saved = await Effect.runPromise(archive.saveEffect(article('private remains')));
  const orphan = await encodeArticle(article('previously evicted contribution'));
  retained.set(orphan.blobHash, {blobHash: orphan.blobHash, size: orphan.size});
  const rows = await Effect.runPromise(archive.libraryEffect());
  const entry = rows.find(row => row.source === 'mesh');
  assert.equal(entry?.contentHash, orphan.blobHash);
  assert.equal((await Effect.runPromise(archive.libraryEffect(orphan.article.url))).some(row => row.source === 'mesh'), false);
  assert.deepEqual(calls, [], 'Listing retained metadata does not start network activity');
  controls.failForget = true;
  await assert.rejects(Effect.runPromise(archive.removeEffect(orphan.blobHash, 'mesh')), /Pin removal failed/);
  assert.equal(retained.size, 1);
  controls.failForget = false;
  await Effect.runPromise(archive.removeEffect(orphan.blobHash, 'mesh'));
  assert.equal(retained.size, 0);
  assert.ok(await writer.getRecord(saved.copyId ?? saved.contentHash));
  assert.equal(await reader.getRecord(orphan.blobHash), null);
});
await test('existing reservations protect old writer records before quota enforcement', async () => {
  const {archive, writer, retained} = fixture({maxWriterRecords: 1});
  const saved = await Effect.runPromise(archive.saveEffect(article('old writer contribution')));
  const file = await writer.getRecord(saved.copyId ?? saved.contentHash);
  assert.ok(file);
  retained.set(file.blobHash, {blobHash: file.blobHash, size: file.size});
  await assert.rejects(Effect.runPromise(archive.saveEffect(article('incoming private'))), /full/);
  assert.equal((await writer.getRecord(saved.copyId ?? saved.contentHash))?.meshRetained, true);
  assert.equal((await Effect.runPromise(archive.libraryEffect())).some(row => row.source === 'mesh'), false);
  await assert.rejects(Effect.runPromise(archive.removeEffect(file.blobHash, 'mesh')), /through its saved article/);
  await Effect.runPromise(archive.removeEffect(saved.contentHash, 'writer'));
  await Effect.runPromise(archive.saveEffect(article('incoming private')));
});

await test('partial rating coverage reaches discovery and explicit refresh, then clears after recovery', () =>
  Effect.runPromise(Effect.gen(function* () {
    const {archive, controls} = fixture();
    const copy = yield* encode(article('partial-ratings'));
    controls.listings = [listingFor(copy)];
    controls.files.set(copy.contentHash, copy);
    controls.votesWarning = 'Some ratings are unavailable. Rankings may be incomplete.';
    const result = yield* archive.browseEffect(copy.article.url);
    assert.equal(result.entries.length, 1);
    assert.equal(result.warning, controls.votesWarning);
    assert.equal((yield* archive.ratingsEffect(copy.contentHash)).warning, controls.votesWarning);
    controls.votesWarning = undefined;
    assert.equal((yield* archive.browseEffect(copy.article.url)).warning, '');
    assert.equal((yield* archive.ratingsEffect(copy.contentHash)).warning, undefined);
  })));

await test('reset contributions preserves every private/downloaded byte and historical sharing while canceling pending state', async () => {
  const f = fixture();
  const privateCopy = await encodeArticle(article('Private reset fixture'));
  const downloaded = await encodeArticle(article('Downloaded reset fixture'));
  await f.writer.saveRecord(privateCopy);
  await f.reader.saveRecord(downloaded, {shared: true});
  f.controls.failListing = true;
  const pending = await Effect.runPromise(f.archive.saveEffect(article('Pending reset fixture'), {share: true}));
  await f.writer.setShared(pending.copyId ?? pending.contentHash, true, Date.now());
  await f.reader.retainForMesh(downloaded.blobHash);
  // Damaged article bytes still belong to the user and reset must not decode/evict them.
  await f.writer.store.update(records => records.map(record => record.contentHash === privateCopy.contentHash
    ? {...record, bytes: new Uint8Array([0])} : record));
  const beforeWriter = await f.writer.store.update(records => records);
  const beforeReader = await f.reader.store.update(records => records);
  assert.ok(await f.receipts.get(pending.contentHash));
  await Effect.runPromise(f.archive.resetContributionsEffect());
  const afterWriter = await f.writer.store.update(records => records);
  const afterReader = await f.reader.store.update(records => records);
  assert.deepEqual(afterWriter, beforeWriter.map(record => ({...record, pendingShare: false, meshRetained: false})));
  assert.deepEqual(afterReader, beforeReader.map(record => ({...record, pendingShare: false, meshRetained: false})));
  assert.equal((await f.writer.listSummaries()).find(record => record.contentHash === pending.contentHash)?.meshRetained, undefined);
  assert.equal(await f.receipts.get(pending.contentHash), null);
  assert.deepEqual(f.calls, ['pin', 'listing', 'reset']);
  assert.equal(f.retained.size, 0);
  assert.equal((await Effect.runPromise(f.archive.readEffect(downloaded.contentHash))).article.title, downloaded.article.title);
});

await test('reset failure keeps archive recovery state and retry reconciles metadata even after mesh commit emptied its ledger', async () => {
  let attempts = 0;
  const f = fixture({resetPinsEffect: () => Effect.sync(() => {
    attempts++;
    if (attempts === 1) throw new Error('Derived mesh reset failed');
    f.retained.clear();
  })});
  f.controls.failListing = true;
  const pending = await Effect.runPromise(f.archive.saveEffect(article('Reset retry fixture'), {share: true}));
  await assert.rejects(Effect.runPromise(f.archive.resetContributionsEffect()), /Derived mesh reset failed/);
  assert.equal((await f.writer.getRecord(pending.copyId ?? pending.contentHash))?.pendingShare, true);
  assert.ok(await f.receipts.get(pending.contentHash));
  const original = f.writer.resetContributions.bind(f.writer);
  f.writer.resetContributions = () => Promise.reject(new Error('Archive flag update failed'));
  await assert.rejects(Effect.runPromise(f.archive.resetContributionsEffect()), /Archive flag update failed/);
  assert.equal(f.retained.size, 0);
  assert.ok(await f.receipts.get(pending.contentHash));
  assert.equal((await f.writer.getRecord(pending.copyId ?? pending.contentHash))?.pendingShare, true);
  f.writer.resetContributions = original;
  await Effect.runPromise(f.archive.resetContributionsEffect());
  const record = await f.writer.getRecord(pending.copyId ?? pending.contentHash);
  assert.equal(record?.pendingShare, false);
  assert.equal(record?.meshRetained, false);
  assert.equal(await f.receipts.get(pending.contentHash), null);
  assert.equal(attempts, 3);
  assert.deepEqual(f.calls, ['pin', 'listing']);
});

await test('reset excludes competing archive workflows and canceled reset joins final metadata cleanup', async () => {
  const started = Deferred.makeUnsafe<void>(), gate = Deferred.makeUnsafe<void>();
  const f = fixture({resetPinsEffect: () => Effect.gen(function*() {
    yield* Deferred.succeed(started, undefined);
    yield* Deferred.await(gate);
    f.retained.clear();
  })});
  const saved = await Effect.runPromise(f.archive.saveEffect(article('Reset exclusion fixture')));
  const controller = new AbortController();
  const resetting = Effect.runPromise(f.archive.resetContributionsEffect(), {signal: controller.signal});
  const rejected = assert.rejects(resetting);
  await Effect.runPromise(Deferred.await(started));
  controller.abort();
  await assert.rejects(Effect.runPromise(f.archive.contributeEffect(saved.contentHash)), /cleanup/);
  await assert.rejects(Effect.runPromise(f.archive.saveEffect(article('Competing save'))), /cleanup/);
  await assert.rejects(Effect.runPromise(f.archive.browseEffect(article('Page').url)), /cleanup/);
  await Effect.runPromise(Deferred.succeed(gate, undefined));
  await rejected;
  assert.equal((await f.writer.getRecord(saved.copyId ?? saved.contentHash))?.pendingShare, false);
  assert.equal((await Effect.runPromise(f.archive.saveEffect(article('After reset')))).shared, false);
});

await test('failed global unpin explains explicit reset while preserving the private article and original error cause', async () => {
  const cause = BoundaryError.from(new Error('Native cleanup failed'));
  const f = fixture({clearPinsEffect: () => Effect.fail(cause)});
  const saved = await Effect.runPromise(f.archive.saveEffect(article('Preserved after cleanup failure')));
  await assert.rejects(Effect.runPromise(f.archive.clearEffect()), /Native cleanup failed.*Options → Reset contributions/);
  assert.equal((await Effect.runPromise(f.archive.readEffect(saved.contentHash))).article.title, 'Preserved after cleanup failure');
});

await test('one archive keeps pending exact file A isolated from private save, cancel, rejected share and removal of equal-content file B', async () => {
  const {archive, writer, controls, receipts} = fixture();
  controls.failListing = true;
  const input = article('same content, separate files');
  const pending = await Effect.runPromise(archive.saveEffect(input, {share: true}));
  assert.ok(pending.copyId);
  const first = await archive.recordEffect(pending.copyId).pipe(Effect.runPromise);
  const receipt = await receipts.get(first.contentHash);
  assert.ok(receipt);
  const saved = await Effect.runPromise(archive.saveEffect({...input, capturedAt: input.capturedAt + 1000}));
  assert.ok(saved.copyId);
  assert.notEqual(saved.copyId, pending.copyId);
  assert.equal(saved.contentHash, pending.contentHash);
  assert.equal((await archive.readEffect(saved.copyId).pipe(Effect.runPromise)).article.capturedAt, input.capturedAt + 1000);
  assert.equal((await archive.readEffect(pending.copyId).pipe(Effect.runPromise)).article.capturedAt, input.capturedAt);
  await assert.rejects(archive.contributeEffect(saved.copyId).pipe(Effect.runPromise), /other pending file/);
  await archive.discardShareEffect(saved.copyId).pipe(Effect.runPromise);
  assert.deepEqual(await receipts.get(first.contentHash), receipt);
  assert.equal((await writer.getRecord(pending.copyId))?.pendingShare, true);
  assert.equal((await writer.getRecord(saved.copyId))?.pendingShare, false);
  await archive.removeEffect(saved.copyId, 'article').pipe(Effect.runPromise);
  assert.deepEqual(await receipts.get(first.contentHash), receipt);
  assert.equal(controls.forgotten.includes(first.blobHash), false);
  assert.equal((await writer.getRecord(pending.copyId))?.pendingShare, true);
  controls.failListing = false;
  assert.equal((await archive.contributeEffect(pending.contentHash).pipe(Effect.runPromise)).cid, cidFor(first));
});
await test('removing a damaged recovery row cannot unpin or discard the healthy exact owner with the same claimed file hash', async () => {
  const {archive, writer, controls, receipts} = fixture();
  controls.failListing = true;
  const saved = await archive.saveEffect(article('healthy retained owner'), {share: true}).pipe(Effect.runPromise);
  assert.ok(saved.copyId);
  const copy = await writer.getRecord(saved.copyId);
  assert.ok(copy);
  const receipt = await receipts.get(copy.contentHash);
  await writer.store.update(records => {const first = records[0]; assert.ok(first); return [...records, {...first, id: 'legacy:damaged', bytes: new Uint8Array([1])}];});
  await archive.removeEffect('legacy:damaged', 'article').pipe(Effect.runPromise);
  assert.deepEqual(await receipts.get(copy.contentHash), receipt);
  assert.deepEqual(controls.forgotten, []);
  assert.deepEqual((await writer.getRecord(saved.copyId))?.bytes, copy.bytes);
});

await test('a damaged private canonical file cannot hide a healthy public recovery file or redirect its local catalog card', async () => {
  const {archive, writer: copies} = fixture();
  const saved = await archive.saveEffect(article('recoverable catalog file')).pipe(Effect.runPromise);
  assert.ok(saved.copyId);
  await copies.store.update(records => {
    const first = records[0]; assert.ok(first);
    return [{...first, bytes: new Uint8Array([1])}, {...first, id: 'legacy:healthy', shared: true}];
  });
  await assert.rejects(archive.readEffect(saved.copyId).pipe(Effect.runPromise));
  const entries = await archive.localCatalogEffect(article('same url').url).pipe(Effect.runPromise);
  assert.equal(entries.length, 1);
  assert.equal(entries[0]?.copyId, 'legacy:healthy');
  assert.equal((await archive.readEffect('legacy:healthy').pipe(Effect.runPromise)).article.title, 'recoverable catalog file');
  assert.equal((await archive.libraryEffect().pipe(Effect.runPromise)).length, 2, 'Damaged metadata stays visible for explicit removal');
});

await test('per-file stop preserves offline bytes and history, and explicit retry repins stale pending receipts', async () => {
  const f = fixture();
  const saved = await Effect.runPromise(f.archive.saveEffect(article('policy-public'), {share: true}));
  const id = saved.copyId;
  assert.ok(id);
  const before = await f.writer.getRecord(id);
  assert.ok(before);
  f.controls.failDisable = true;
  await assert.rejects(Effect.runPromise(f.archive.stopFileEffect(id)), /Could not confirm/);
  const read = await Effect.runPromise(f.archive.readEffect(id));
  assert.equal(read.servingOff, true);
  assert.equal(read.shared, true);
  assert.equal((await f.writer.getRecord(id))?.meshRetained, true);
  assert.deepEqual((await f.writer.getRecord(id))?.bytes, before.bytes);
  f.controls.failDisable = false;
  await Effect.runPromise(f.archive.stopFileEffect(id));
  assert.equal(await f.receipts.get(before.contentHash), null);
  assert.equal((await f.writer.getRecord(id))?.meshRetained, false);
  await f.receipts.put({copyId: id, contentHash: before.contentHash, blobHash: before.blobHash, size: before.size, pinned: true, cid: cidFor(before), routes});
  const pinCount = f.calls.filter(call => call === 'pin').length;
  const resumed = await Effect.runPromise(f.archive.contributeEffect(id));
  assert.equal(resumed.shared, true);
  assert.equal(f.calls.filter(call => call === 'pin').length, pinCount + 1);
  assert.equal((await Effect.runPromise(f.archive.readEffect(id))).servingOff, false);
  await Effect.runPromise(f.archive.stopFileEffect(id));
  await f.receipts.put({copyId: id, contentHash: before.contentHash, blobHash: before.blobHash, size: before.size, pinned: true, cid: cidFor(before), routes});
  const resaved = await Effect.runPromise(f.archive.saveEffect(before.article, {share: true}));
  assert.equal(resaved.shared, true);
  assert.equal(f.calls.filter(call => call === 'pin').length, pinCount + 2, 'Explicit save-and-share also replaces an OFF file stale pin receipt');
});

await test('successful file stop releases only that exact payload from archive eviction protection', async () => {
  const f = fixture({maxWriterRecords: 2});
  const first = await Effect.runPromise(f.archive.saveEffect(article('stopped oldest'), {share: true}));
  const other = await Effect.runPromise(f.archive.saveEffect(article('retained other'), {share: true}));
  assert.ok(first.copyId);
  assert.ok(other.copyId);
  await Effect.runPromise(f.archive.stopFileEffect(first.copyId));
  await Effect.runPromise(f.archive.saveEffect(article('private new')));
  assert.equal(await f.writer.getRecord(first.copyId), null);
  assert.equal((await f.writer.getRecord(other.copyId))?.meshRetained, true);
});

await test('selected public copies contribute only after explicit future-copy consent; reads and private copies stay inert', async () => {
  const f = fixture();
  const publicCopy = await f.writer.saveRecord(await encodeArticle(article('selected public')), {shared: true});
  const privateCopy = await f.writer.saveRecord(await encodeArticle(article('selected private')));
  assert.equal(await Effect.runPromise(f.archive.contributionPolicyEffect()), false);
  assert.equal(await Effect.runPromise(f.archive.autoContributeEffect(publicCopy.blobHash)), null);
  assert.deepEqual(f.calls, []);
  await Effect.runPromise(f.archive.contributionPolicyEffect(true));
  await Effect.runPromise(f.archive.readEffect(publicCopy.blobHash));
  await Effect.runPromise(f.archive.localCatalogEffect(publicCopy.article.url));
  assert.equal(await Effect.runPromise(f.archive.autoContributeEffect(privateCopy.blobHash)), null);
  assert.deepEqual(f.calls, []);
  assert.equal((await Effect.runPromise(f.archive.autoContributeEffect(publicCopy.blobHash)))?.shared, true);
  assert.deepEqual(f.calls, ['pin', 'listing']);
  await Effect.runPromise(f.archive.stopFileEffect(publicCopy.blobHash));
  assert.equal(await Effect.runPromise(f.archive.autoContributeEffect(publicCopy.blobHash)), null);
  assert.equal(f.disabled.has(publicCopy.blobHash), true);
  await Effect.runPromise(f.archive.pauseEffect());
  assert.equal(await f.writer.selectedContribution(), false);
});
await test('global off joins an owned automatic pin finalizer before pausing and prevents late publication', async () => {
  const started = Deferred.makeUnsafe<void>();
  const cleanup = Deferred.makeUnsafe<void>();
  const cleanupStarted = Deferred.makeUnsafe<void>();
  const f = fixture({pinEffect: () => Effect.acquireUseRelease(
    Deferred.succeed(started, undefined), () => Effect.never,
    () => Effect.gen(function* () {yield* Deferred.succeed(cleanupStarted, undefined); yield* Deferred.await(cleanup);})
  )});
  const publicCopy = await f.writer.saveRecord(await encodeArticle(article('cancellable automatic')), {shared: true});
  await f.writer.selectedContribution(true);
  const auto = Effect.runPromise(f.archive.autoContributeEffect(publicCopy.blobHash));
  const interrupted = assert.rejects(auto);
  await Effect.runPromise(Deferred.await(started));
  const stopped = Effect.runPromise(f.archive.pauseEffect());
  await Effect.runPromise(Deferred.await(cleanupStarted));
  assert.equal(await f.writer.selectedContribution(), false);
  assert.equal(f.calls.includes('pause'), false);
  await assert.rejects(Effect.runPromise(f.archive.contributionPolicyEffect(true)), /Wait for contribution to stop/);
  await Effect.runPromise(Deferred.succeed(cleanup, undefined));
  await stopped;
  await interrupted;
  assert.deepEqual(f.calls, ['pause']);
  assert.equal((await f.writer.getRecord(publicCopy.blobHash))?.shared, true);
});
await test('future-copy consent persists strictly, defaults false and fails closed on malformed metadata', async () => {
  const name = crypto.randomUUID();
  const first = new LocalVault({name, indexedDB});
  assert.equal(await first.selectedContribution(), false);
  await first.selectedContribution(true);
  assert.equal(await new LocalVault({name, indexedDB}).selectedContribution(), true);
  const db = await first.store.open();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction('migration', 'readwrite');
    tx.objectStore('migration').put('true', 'selected-public-contribution');
    tx.oncomplete = () => resolve(); tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('Fixture policy metadata write aborted'));
  });
  await assert.rejects(first.selectedContribution(), /could not be saved or read/);
  await first.selectedContribution(false);
  assert.equal(await first.selectedContribution(), false);
});
await test('a failed durable global-off write still attempts physical pause and reports uncertainty', async () => {
  const f = fixture();
  Object.defineProperty(f.writer, 'selectedContribution', {value: () => Promise.reject(new Error('Policy disk failure'))});
  await assert.rejects(Effect.runPromise(f.archive.pauseEffect()), /could not be disabled durably/);
  assert.deepEqual(f.calls, ['pause']);
});
await test('automatic contribution preserves another exact variant pending receipt and returns a readable warning', async () => {
  const f = fixture();
  const a = await f.writer.saveRecord(await encodeArticle(article('same public content')), {shared: true});
  const b = await f.writer.saveRecord(await encodeArticle({...a.article, capturedAt: a.article.capturedAt + 1}), {shared: true});
  await f.writer.selectedContribution(true);
  const receipt = await f.receipts.put({copyId: a.blobHash, contentHash: a.contentHash, blobHash: a.blobHash, size: a.size, pinned: false});
  const result = await Effect.runPromise(f.archive.autoContributeEffect(b.blobHash));
  assert.match(result?.shareError ?? '', /other pending file/);
  assert.deepEqual(await f.receipts.get(a.contentHash), receipt);
  assert.deepEqual(f.calls, []);
  assert.deepEqual((await f.writer.getRecord(b.blobHash))?.bytes, b.bytes);
});
await test('cancel selected automatic work joins cleanup without changing global or file consent', async () => {
  const started = Deferred.makeUnsafe<void>();
  let finalized = false;
  const f = fixture({pinEffect: () => Effect.acquireUseRelease(Deferred.succeed(started, undefined), () => Effect.never,
    () => Effect.sync(() => {finalized = true;}))});
  const copy = await f.writer.saveRecord(await encodeArticle(article('cancel selected public')), {shared: true});
  await f.writer.selectedContribution(true);
  const requestId = crypto.randomUUID();
  const automatic = Effect.runPromise(f.archive.autoContributeEffect(copy.blobHash, requestId));
  const rejected = assert.rejects(automatic);
  await Effect.runPromise(Deferred.await(started));
  await Effect.runPromise(f.archive.cancelAutoEffect(copy.blobHash, crypto.randomUUID()));
  assert.equal(finalized, false, 'A stale or unrelated reader cannot cancel the current selected action');
  await Effect.runPromise(f.archive.cancelAutoEffect(copy.blobHash, requestId));
  await rejected;
  assert.equal(finalized, true);
  assert.equal(await f.writer.selectedContribution(), true);
  assert.equal(f.disabled.has(copy.blobHash), false);
  assert.deepEqual(f.calls, []);
});
await test('delayed ON followed by OFF cannot overwrite a newer explicit ON after the stop completes', async () => {
  const f = fixture();
  const store = f.writer.selectedContribution.bind(f.writer);
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let first = true;
  Object.defineProperty(f.writer, 'selectedContribution', {value: async (enabled?: boolean) => {
    if (enabled === true && first) {first = false; started.resolve(); await release.promise;}
    return store(enabled);
  }});
  const on = Effect.runPromise(f.archive.contributionPolicyEffect(true));
  const obsolete = assert.rejects(on, /paused while/);
  await started.promise;
  const off = Effect.runPromise(f.archive.pauseEffect());
  await assert.rejects(Effect.runPromise(f.archive.contributionPolicyEffect(true)), /Wait for contribution to stop/);
  release.resolve();
  await obsolete;
  await off;
  assert.equal(await store(), false);
  await Effect.runPromise(f.archive.contributionPolicyEffect(true));
  assert.equal(await store(), true);
});
await test('a selected lookup spanning global off-on or file stop cannot adopt the newer contribution intent', async () => {
  for (const action of ['global', 'file'] as const) {
    const f = fixture();
    const copy = await f.writer.saveRecord(await encodeArticle(article(`delayed selected ${action}`)), {shared: true});
    await f.writer.selectedContribution(true);
    const lookup = f.writer.getRecord.bind(f.writer);
    const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    let first = true;
    Object.defineProperty(f.writer, 'getRecord', {value: async (id: string) => {
      if (first) {first = false; started.resolve(); await release.promise;}
      return lookup(id);
    }});
    const automatic = Effect.runPromise(f.archive.autoContributeEffect(copy.blobHash));
    await started.promise;
    if (action === 'global') {
      await Effect.runPromise(f.archive.pauseEffect());
      await Effect.runPromise(f.archive.contributionPolicyEffect(true));
    } else await Effect.runPromise(f.archive.stopFileEffect(copy.blobHash));
    release.resolve();
    assert.match((await automatic)?.shareError ?? '', /changed while/);
    assert.equal(f.calls.includes('pin'), false);
    assert.equal(f.calls.includes('listing'), false);
  }
});
await test('concurrent selected opens of the same exact file share one owned contribution', async () => {
  const started = Deferred.makeUnsafe<void>(), release = Deferred.makeUnsafe<void>();
  let pins = 0;
  const f = fixture({pinEffect: copy => Effect.gen(function* () {
    pins++;
    yield* Deferred.succeed(started, undefined);
    yield* Deferred.await(release);
    return {blobHash: copy.blobHash, size: copy.size, cid: cidFor(copy), routes};
  })});
  const copy = await f.writer.saveRecord(await encodeArticle(article('coalesced selected')), {shared: true});
  await f.writer.selectedContribution(true);
  const a = Effect.runPromise(f.archive.autoContributeEffect(copy.blobHash));
  await Effect.runPromise(Deferred.await(started));
  const b = Effect.runPromise(f.archive.autoContributeEffect(copy.blobHash));
  await new Promise<void>(resolve => setImmediate(resolve));
  await Effect.runPromise(Deferred.succeed(release, undefined));
  assert.equal((await a)?.cid, (await b)?.cid);
  assert.equal(pins, 1);
  assert.equal(f.calls.filter(call => call === 'listing').length, 1);
});
await test('an interrupted coalesced waiter cannot hide its owners automatic job from global stop', async () => {
  const started = Deferred.makeUnsafe<void>(), cleanupStarted = Deferred.makeUnsafe<void>(), cleanup = Deferred.makeUnsafe<void>();
  const f = fixture({pinEffect: () => Effect.acquireUseRelease(Deferred.succeed(started, undefined), () => Effect.never,
    () => Effect.gen(function* () {yield* Deferred.succeed(cleanupStarted, undefined); yield* Deferred.await(cleanup);}))});
  const copy = await f.writer.saveRecord(await encodeArticle(article('owned coalesced automatic')), {shared: true});
  await f.writer.selectedContribution(true);
  const owner = Effect.runPromise(f.archive.autoContributeEffect(copy.blobHash));
  const ownerRejected = assert.rejects(owner);
  await Effect.runPromise(Deferred.await(started));
  const controller = new AbortController();
  const waiter = Effect.runPromise(f.archive.autoContributeEffect(copy.blobHash), {signal: controller.signal});
  const waiterRejected = assert.rejects(waiter);
  await new Promise<void>(resolve => setImmediate(resolve));
  controller.abort();
  await waiterRejected;
  const paused = Effect.runPromise(f.archive.pauseEffect());
  await Effect.runPromise(Deferred.await(cleanupStarted));
  assert.equal(f.calls.includes('pause'), false, 'Physical pause waits for the registered owner native cleanup');
  await Effect.runPromise(Deferred.succeed(cleanup, undefined));
  await paused;
  await ownerRejected;
  assert.deepEqual(f.calls, ['pause']);
});
await test('global off during an awaited policy read rejects admission before spawning automatic work', async () => {
  const f = fixture();
  const copy = await f.writer.saveRecord(await encodeArticle(article('policy admission race')), {shared: true});
  const store = f.writer.selectedContribution.bind(f.writer);
  await store(true);
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let first = true;
  Object.defineProperty(f.writer, 'selectedContribution', {value: async (enabled?: boolean) => {
    const value = await store(enabled);
    if (enabled === undefined && first) {first = false; started.resolve(); await release.promise;}
    return value;
  }});
  const auto = Effect.runPromise(f.archive.autoContributeEffect(copy.blobHash));
  await started.promise;
  const pause = Effect.runPromise(f.archive.pauseEffect());
  release.resolve();
  assert.match((await auto)?.shareError ?? '', /changed while/);
  await pause;
  assert.deepEqual(f.calls, ['pause']);
  assert.equal((await f.writer.listSummaries())[0]?.pendingShare, false);
});

await test('provider pin targets preserve selected exact CID and never start a private copy sharing', async () => {
  const f = fixture();
  const first = await Effect.runPromise(encode(article('Pin target')));
  const second = await Effect.runPromise(encode({...article('Pin target'), capturedAt: first.article.capturedAt + 1}));
  assert.equal(first.contentHash, second.contentHash);
  await f.writer.saveRecord({...first, knownCid: cidFor(first)}, {shared: true});
  await f.writer.saveRecord({...second, knownCid: cidFor(second)}, {shared: true});
  const before = f.calls.length;
  assert.equal((await Effect.runPromise(f.archive.pinningTargetEffect(first.blobHash))).cid, cidFor(first));
  assert.equal((await Effect.runPromise(f.archive.pinningTargetEffect(second.blobHash))).cid, cidFor(second));
  const privateCopy = await Effect.runPromise(encode(article('Still private')));
  await f.writer.saveRecord(privateCopy);
  await assert.rejects(Effect.runPromise(f.archive.pinningTargetEffect(privateCopy.blobHash)), /no known IPFS/);
  assert.equal(f.calls.length, before);
  assert.deepEqual((await f.writer.getRecord(first.blobHash))?.bytes, first.bytes);
  await Effect.runPromise(f.archive.contributeEffect(first.blobHash));
  assert.deepEqual((await Effect.runPromise(f.archive.pinningTargetEffect(first.blobHash))).origins, routes);
});

await test('rediscovered same-byte root aliases keep the stored graph and all exact owner targets stable', async () => {
  for (const legacy of [false, true]) {
    const selected: ArticleCopy[] = [];
    const f = fixture({pinEffect: copy => Effect.sync(() => {selected.push(copy);return {cid:copy.knownCid ?? cidFor(copy),blobHash:copy.blobHash,size:copy.size,routes};})});
    const copy=await encodeArticle(article(`Stable original root ${legacy}`)), root=cidFor(copy), dag=[{cid:root,bytes:copy.bytes}];
    const stored=await f.writer.saveRecord({...copy,...(legacy?{}:{knownCid:root,dag})},{shared:true,pendingShare:true});
    await f.receipts.put({contentHash:copy.contentHash,copyId:stored.id,blobHash:copy.blobHash,size:copy.size,cid:root,routes,pinned:true});
    f.retained.set(copy.blobHash,{blobHash:copy.blobHash,size:copy.size});
    const alias=CID.createV1(0x70,createDigest(0x12,new Uint8Array(32).fill(7))).toString();
    f.controls.listings=[{...listingFor(copy),cid:alias}];
    f.controls.files.set(copy.blobHash,{...copy,knownCid:alias});
    const browsed=await Effect.runPromise(f.archive.browseEffect(copy.article.url));
    assert.equal(browsed.entries.length,1);
    const saved=await f.writer.getRecord(copy.blobHash);assert.equal(saved?.knownCid,root);
    assert.deepEqual(saved?.dag,legacy?undefined:dag);
    assert.equal((await Effect.runPromise(f.archive.pinningTargetEffect(copy.blobHash))).cid,root);
    assert.equal((await f.receipts.get(copy.contentHash))?.cid,root);
    assert.equal((await Effect.runPromise(f.archive.readEffect(copy.blobHash))).copyId,copy.blobHash);
    await f.receipts.delete(copy.contentHash);
    await Effect.runPromise(f.archive.contributeEffect(copy.blobHash));
    assert.equal(selected[0]?.knownCid,root);assert.deepEqual(selected[0]?.dag,legacy?undefined:dag);
  }
});
