import {CID} from 'multiformats/cid';
import {create as createDigest} from 'multiformats/hashes/digest';
import { BoundaryError } from '../src/domain/errors.ts';
import { Effect, Schema } from 'effect';
import type { BrowserContext, Page } from 'playwright';
import type { Server } from 'node:http';
import type { Article } from '../src/domain/types.ts';
import type { Replies } from '../src/pages/ui.ts';
// RUN_TEST_DRIVES=1 pnpm exec tsx scripts/test-drive.ts. Without the flag, print the prepared scenario inventory.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { JSDOM } from 'jsdom';
import { articleText } from '../src/extraction/sanitize.ts';
import { mkdtemp, cp, readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
import {createServer as createHttpsServer} from 'node:https';
import {execFileSync} from 'node:child_process';
import {X509Certificate, createHash} from 'node:crypto';
import { once } from 'node:events';
import { createAggregatorServer } from '../aggregator/server.ts';
import { AggregatorStore } from '../aggregator/store.ts';
import { encodeArticle, hashUrl } from '../src/domain/article.ts';
import { PUBLIC_BOOTSTRAP_ROUTES } from '../src/domain/routes.ts';

const prose =
  'This original synthetic field notebook explains observations, methods, and conclusions in enough detail for an independent reader. ';
const content = `<p>${prose.repeat(30)}</p>`;
interface DriveResult {
  number: number; name: string; startedAt: string; actions: string[]; assertions: string[];
  passed: boolean; error?: string; durationMs?: number; evidence?: string | null;
}
interface DraftOptions { title?: string; html?: string; url?: string }
const results: DriveResult[] = [];
const Reply = Schema.Union([
  Schema.Struct({ok: Schema.Literals([true]), data: Schema.Unknown}),
  Schema.Struct({ok: Schema.Literals([false]), error: Schema.optionalKey(Schema.String)})
]);
const recheck = (process.env.TEST_DRIVE_RECHECK || '')
  .split(',')
  .filter(Boolean)
  .map(Number);
const runStamp = new Date().toISOString().replace(/[:.]/g, '-');
const priorLog = await readFile('artifacts/TEST-DRIVE.md', 'utf8').catch(() => '');
let buildHash = '';
let context: BrowserContext | undefined;
function browser(): BrowserContext { assert.ok(context, 'The test browser is not initialized.'); return context; }
let popup: Page;
let base = '', origin = '';
let directory: string;
let fixtureServer: Server;
let pinFixtureServer: ReturnType<typeof createHttpsServer> | undefined;
const pinFixtureTraffic: {method: string; origin?: string; path?: string; privateNetwork?: string}[] = [];
let pendingHash: string | undefined;
let lastPage: Page | undefined;
const actionLog: string[] = [];
const publicRequests: string[] = [];
function record(action: string) {
  actionLog.push(action);
}
async function activate(page: Page, selector: string) {
  lastPage = page;
  record(`Keyboard Enter: ${selector}`);
  const target = page.locator(selector).first();
  const closed = target.locator('xpath=ancestor::details[not(@open)]');
  while (!(await target.isVisible()) && await closed.count()) {
    await closed.first().locator(':scope > summary').focus();
    await page.keyboard.press('Enter');
  }
  await target.focus();
  await page.keyboard.press('Enter');
}
async function call<A extends keyof Replies>(action: A, fields: Record<string, unknown> = {}, page: Page = popup): Promise<{ok:true;data:Replies[A]}|{ok:false;error?:string}> {
  record(`Extension message: ${action}`);
  const raw: unknown = await page.evaluate(
    (message) => chrome.runtime.sendMessage<unknown>({ target: 'background', ...message }),
    { action, ...fields }
  );
  const result = Schema.decodeUnknownSync(Reply)(raw);
  return result.ok ? {ok:true,data:result.data as Replies[A]} : result;
}
async function successful<A extends keyof Replies>(action: A, fields: Record<string, unknown> = {}, page: Page = popup): Promise<Replies[A]> {
  const result = await call(action, fields, page);
  assert.ok(result.ok, JSON.stringify(result));
  return result.data;
}
async function draft({
  title = 'Original test fixture',
  html = content,
  url
}: DraftOptions = {}) {
  const id = crypto.randomUUID();
  record('Seed a sealed original synthetic preview (edge-state setup only)');
  const dom = new JSDOM(html);
  const textContent = articleText(dom.window.document.body);
  dom.window.close();
  await popup.evaluate(
    async ({ id, title, html, url, textContent }) => {
      const article: Article & {textContent: string} = {
        url,
        title,
        byline: 'Synthetic test writer',
        capturedAt: Date.now(),
        content: html,
        textContent
      };
      const input = JSON.stringify([
        article.url,
        article.title,
        article.byline,
        article.content,
        article.textContent,
        article.capturedAt,
        article.imageLimitExceeded === true,
        article.imageWarning || ''
      ]);
      const digest = new Uint8Array(
        await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input))
      );
      const seal = [...digest]
        .map((byte) => byte.toString(16).padStart(2, '0'))
        .join('');
      await chrome.storage.session.set({
        ['draft:' + id]: article,
        ['seal:' + id]: seal
      });
    },
    { id, title, html, textContent, url: url || `https://example.org/test-drive-${id}` }
  );
  return id;
}
async function seededSave(options: DraftOptions = {}) {
  return successful('SAVE', { id: await draft(options), share: false });
}
async function markPendingFixture(id: string) {
  record('Protect one synthetic pending record in the disposable primary archive; no pin or listing');
  await popup.evaluate(id => new Promise<void>((resolve, reject) => {
    const open = indexedDB.open('emberpage-articles-v1');
    open.onerror = () => reject(open.error ?? new Error('Fixture archive failed'));
    open.onsuccess = () => {
      const db = open.result, tx = db.transaction('records', 'readwrite'), store = tx.objectStore('records'), read = store.get(id);
      read.onsuccess = () => {const row: unknown = read.result; if (!row || typeof row !== 'object') {tx.abort(); return;} store.put({...row, pendingShare: true});};
      tx.oncomplete = () => {db.close(); resolve();};
      tx.onerror = tx.onabort = () => {db.close(); reject(tx.error ?? new Error('Fixture pending flag failed'));};
    };
  }), id);
}
async function reviewDraft(options: DraftOptions) {
  const id = await draft(options);
  const page = await browser().newPage();
  await page.goto(`${base}/review.html?id=${id}`);
  await page.waitForFunction(() => document.querySelector<HTMLInputElement>('#save')?.disabled === false);
  lastPage = page;
  return { page, id };
}
async function reset() {
  await browser().setOffline(false);
  await successful('CLEAR');
  await popup.evaluate(() => chrome.storage.session.clear());
  for (const page of browser().pages()) if (page !== popup) await page.close();
  await popup.reload();
  await popup.locator('#app').waitFor({ state: 'visible' });
}
async function capture(path = '/article', action = 'previewMenu') {
  record(`Open local original article: ${path}`);
  const source = await browser().newPage();
  await source.goto(origin + path);
  await source.bringToFront();
  await popup.reload();
  await popup.waitForFunction(
    () => document.querySelector<HTMLInputElement>('#capture')?.disabled === false
  );
  const opened = browser().waitForEvent('page');
  await activate(popup, `#${action}`);
  const review = await opened;
  await review.waitForLoadState();
  await review.waitForFunction(
    () => document.querySelector<HTMLInputElement>('#text-only')?.disabled === false
  );
  lastPage = review;
  return review;
}
async function waitForReader(page: Page) {
  await page.waitForURL('**/reader.html?*');
  await page.waitForFunction(() => (document.querySelector('#article')?.textContent?.length ?? 0) > 0);
}
async function readSaved() {
  await popup.reload();
  await activate(popup, '#manage');
  await popup.locator('#library-list .item-main').first().waitFor();
  const opened = browser().waitForEvent('page');
  await activate(popup, '#library-list .item-main');
  const reading = await opened;
  await reading.waitForLoadState();
  await reading.waitForFunction(() => (document.querySelector('#article')?.textContent?.length ?? 0) > 0);
  lastPage = reading;
  return reading;
}
const scenarios = [
  {
    name: 'First launch opens current-page tools without contacting public services',
    reset: false,
    async run() {
      await popup.locator('#library-list .empty').waitFor({ state: 'attached' });
      assert.equal(await popup.locator('#library-view').isVisible(), false);
      assert.equal(await popup.locator('#capture').isDisabled(), true);
      assert.equal(await popup.locator('#browse').isDisabled(), true);
      assert.equal(await popup.locator('#app').isVisible(), true);
      assert.equal(await popup.locator('#welcome,#accept').count(), 0);
      assert.equal(await popup.locator('#options').getAttribute('open'), null);
      assert.match(await popup.locator('#options').textContent() || '', /public/);
      assert.deepEqual(publicRequests, []);
      return ['Unsupported page has one instruction and disabled page actions', 'Options closed', 'No automatic network publication or queries'];
    }
  },
  {
    name: 'Current page filtering, full archive management and lookup are keyboard accessible',
    reset: false,
    async run() {
      const source = await browser().newPage();
      await source.goto(origin + '/article?utm_source=test');
      await seededSave({ title: 'Matching saved article', url: origin + '/article' });
      await seededSave({ title: 'Unrelated saved article', url: origin + '/unrelated' });
      await source.bringToFront();
      await popup.reload();
      await popup.getByRole('button', { name: 'Matching saved article', exact: false }).waitFor();
      assert.equal(await popup.locator('[data-view]').count(), 0);
      assert.equal(await popup.locator('#library-list .item').count(), 1);
      assert.doesNotMatch(await popup.locator('#library-list').textContent() || '', /Unrelated/);
      assert.equal(await popup.getByRole('button', { name: 'Find saved copies', exact: true }).isVisible(), true);
      assert.deepEqual(publicRequests, [], 'Local page filtering never queries public services');
      let providerState = 'queued', providerOperation = '', providerOffline = false;
      const providerMethods: string[] = [], providerOrigins: (string | undefined)[] = [];
      let targetCid = '';
      pinFixtureServer = createHttpsServer({key: await readFile(join(directory, 'pin.key')), cert: await readFile(join(directory, 'pin.crt'))}, (request, response) => {
        providerMethods.push(request.method ?? ''); providerOrigins.push(request.headers.origin);
        pinFixtureTraffic.push({method: request.method ?? '', origin: request.headers.origin, path: request.url,
          privateNetwork: typeof request.headers['access-control-request-private-network'] === 'string' ? request.headers['access-control-request-private-network'] : undefined});
        if (providerOffline) {request.socket.destroy(); return;}
        const headers = {'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization,content-type',
          'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS', 'Content-Type': 'application/json'};
        if (request.method === 'OPTIONS') {response.writeHead(204, headers); response.end(); return;}
        if (request.headers.authorization !== 'Bearer synthetic-fixture-token' || request.headers.cookie || request.headers.referer) {
          response.writeHead(401, headers); response.end('{}'); return;
        }
        let raw = '';
        request.on('data', (chunk: Buffer) => {raw += chunk.toString();});
        request.on('end', () => {
          try {
            if (request.method === 'POST') {
              const body = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({cid: Schema.String, meta: Schema.Struct({emberpage_operation: Schema.String})})))(raw);
              assert.equal(body.cid, targetCid); providerOperation = body.meta.emberpage_operation; providerState = 'queued';
            }
            if (request.method === 'DELETE') {response.writeHead(202, headers); response.end(); return;}
            response.writeHead(request.method === 'POST' ? 202 : 200, headers);
            response.end(JSON.stringify({requestid: 'synthetic-request:1', status: providerState, pin: {cid: targetCid, meta: {emberpage_operation: providerOperation}}}));
          } catch {response.writeHead(500, headers); response.end('{}');}
        });
      });
      await new Promise<void>(resolve => pinFixtureServer?.listen(0, '127.0.0.1', resolve));
      const pinAddress = pinFixtureServer.address(); assert.ok(pinAddress && typeof pinAddress === 'object');
      const fixtureEndpoint = `https://pin.example.org:${pinAddress.port}/psa`;
      const beforePinningRequests = publicRequests.length;
      await activate(popup, '#pinning-settings > summary');
      await popup.locator('#pinning-endpoint').fill(fixtureEndpoint);
      await popup.locator('#pinning-token').fill('synthetic-fixture-token');
      await activate(popup, '#save-pinning');
      await popup.waitForFunction(() => document.querySelector('#pinning-state')?.textContent?.includes('Settings saved locally'));
      assert.equal(await popup.locator('#pinning-token').inputValue(), '');
      const config = await successful('PINNING_CONFIG');
      assert.deepEqual(config, {endpoint: fixtureEndpoint, configured: true});
      for (const colorScheme of ['light', 'dark'] as const) {
        await popup.emulateMedia({colorScheme});
        await popup.screenshot({path: `artifacts/pinning-settings-${colorScheme}.png`, fullPage: true});
        await popup.locator('#pinning-settings > summary').scrollIntoViewIfNeeded();
        await popup.screenshot({path: `artifacts/pinning-settings-overview-${colorScheme}.png`, fullPage: true});
        await popup.locator('#save-pinning').scrollIntoViewIfNeeded();
      }
      await popup.reload();
      await activate(popup, '#pinning-settings > summary');
      assert.equal(await popup.locator('#pinning-token').inputValue(), '');
      assert.equal(await popup.locator('#pinning-endpoint').inputValue(), fixtureEndpoint);
      record('Synthetic local HTTPS standard pin API with constrained ephemeral-certificate SPKI: real worker CORS/HTTP and reader IPC, not provider retention or independent retrieval.');
      const selectedFile = (await successful('LIBRARY')).find(copy => copy.title === 'Matching saved article');
      assert.ok(selectedFile);
      targetCid = CID.createV1(0x55, createDigest(0x12, Uint8Array.from(Buffer.from(selectedFile.id, 'hex')))).toString();
      const pinReader = await browser().newPage();
      await pinReader.goto(`${base}/reader.html?id=${selectedFile.id}`);
      await pinReader.waitForFunction(() => (document.querySelector('#article')?.textContent?.length ?? 0) > 1000);
      await activate(pinReader, '#remote-pinning > summary');
      await pinReader.getByText('Pinning status unavailable.', {exact: false}).waitFor();
      assert.equal(await pinReader.locator('#request-remote-pin').isDisabled(), true, 'Private copy never starts sharing merely to get a CID');
      assert.equal(providerMethods.length, 0);
      await popup.evaluate(({id, cid}) => new Promise<void>((resolve, reject) => {
        const open = indexedDB.open('emberpage-articles-v1'); open.onerror = () => reject(open.error ?? new Error('Fixture database open failed'));
        open.onsuccess = () => {const db = open.result, tx = db.transaction('records', 'readwrite'), store = tx.objectStore('records'), read = store.get(id);
          read.onsuccess = () => {const row: unknown = read.result; if (!row || typeof row !== 'object') {tx.abort(); return;} store.put({...row, knownCid: cid});};
          tx.oncomplete = () => {db.close(); resolve();}; tx.onerror = tx.onabort = () => {db.close(); reject(tx.error ?? new Error('Fixture transaction failed'));};};
      }), {id: selectedFile.id, cid: targetCid});
      await pinReader.reload();
      await pinReader.waitForFunction(() => (document.querySelector('#article')?.textContent?.length ?? 0) > 1000);
      await activate(pinReader, '#remote-pinning > summary');
      await pinReader.waitForFunction(() => document.querySelector<HTMLButtonElement>('#request-remote-pin')?.disabled === false);
      assert.equal(providerMethods.length, 0, 'Local status never contacts provider');
      await activate(pinReader, '#request-remote-pin');
      await pinReader.waitForFunction(() => !document.querySelector('#remote-pin-status')?.textContent?.includes('Contacting'));
      const remoteText = await pinReader.locator('#remote-pin-status').textContent() ?? '';
      if (!remoteText.includes('Service last reported queued')) {
        const worker = browser().serviceWorkers()[0]; assert.ok(worker);
        const probe = await worker.evaluate(async endpoint => {
          const results: unknown[] = [];
          for (const grouped of [true, false]) {
            try {
              const request = {fetch};
              const response = grouped ? await request.fetch(endpoint + '/pins') : await fetch(endpoint + '/pins');
              results.push({grouped, status: response.status});
            } catch (error) {results.push({grouped, error: error instanceof Error ? error.message : 'request failed'});}
          }
          return results;
        }, fixtureEndpoint);
        assert.fail(JSON.stringify({remoteText, traffic: pinFixtureTraffic, probe}));
      }
      providerState = 'pinning'; await activate(pinReader, '#refresh-remote-pin'); await pinReader.getByText('Service last reported pinning.', {exact: false}).waitFor();
      providerState = 'pinned'; await activate(pinReader, '#refresh-remote-pin'); await pinReader.getByText('Service last reported pinned.', {exact: false}).waitFor();
      for (const colorScheme of ['light', 'dark'] as const) {
        await pinReader.emulateMedia({colorScheme}); await pinReader.screenshot({path: `artifacts/remote-pinning-${colorScheme}.png`, fullPage: true});
      }
      providerOffline = true; await activate(pinReader, '#refresh-remote-pin');
      await pinReader.getByText('Service result unconfirmed.', {exact: false}).waitFor();
      assert.ok((await pinReader.locator('#article').textContent() ?? '').length > 1000);
      providerOffline = false; await activate(pinReader, '#cancel-remote-pin'); await pinReader.getByText('Service accepted removal', {exact: false}).waitFor();
      providerOffline = true; await activate(pinReader, '#request-remote-pin'); await pinReader.getByText('Service result unconfirmed.', {exact: false}).waitFor();
      const beforeForget = providerMethods.length;
      await activate(pinReader, '#forget-remote-pin > summary'); await activate(pinReader, '#confirm-forget-pin');
      await pinReader.getByText('No service pin requested for this file.', {exact: true}).waitFor();
      assert.equal(providerMethods.length, beforeForget, 'Confirmed local forget has no provider side effects');
      providerOffline = false; await activate(pinReader, '#request-remote-pin'); await pinReader.getByText('Service last reported queued.', {exact: false}).waitFor();
      providerState = 'failed'; await activate(pinReader, '#refresh-remote-pin'); await pinReader.getByText('Service last reported failure.', {exact: false}).waitFor();
      await activate(pinReader, '#cancel-remote-pin'); await pinReader.getByText('Service accepted removal', {exact: false}).waitFor();
      const beforeHistoryReset = providerMethods.length;
      const historyConfig = await successful('PINNING_CONFIG'), historyLibrary = await successful('LIBRARY');
      await activate(popup, '#forget-pinning-history > summary');
      assert.equal(providerMethods.length, beforeHistoryReset, 'Opening history confirmation is inert');
      await activate(popup, '#confirm-forget-pinning-history');
      await popup.getByText('Local request history forgotten. Service pins may remain.', {exact: true}).waitFor();
      assert.equal(providerMethods.length, beforeHistoryReset, 'History reset never contacts provider');
      assert.deepEqual(await successful('PINNING_CONFIG'), historyConfig);
      assert.deepEqual(await successful('LIBRARY'), historyLibrary);
      const pinHistory = await popup.evaluate(() => chrome.storage.local.get('emberpagePinningRequests'));
      assert.equal(pinHistory.emberpagePinningRequests, undefined);
      await activate(popup, '#remove-pinning');
      await popup.waitForFunction(() => document.querySelector('#pinning-state')?.textContent?.includes('settings removed'));
      await activate(pinReader, '#remote-pinning > summary'); await activate(pinReader, '#remote-pinning > summary');
      await pinReader.getByText('Configure an optional service', {exact: false}).waitFor();
      assert.equal(await pinReader.locator('#request-remote-pin').isDisabled(), true);
      await pinReader.close();
      assert.ok(providerMethods.includes('OPTIONS'), 'Permissionless cross-origin request uses native CORS preflight');
      assert.ok(providerOrigins.includes(base), 'Provider sees only the extension origin');
      pinFixtureServer.closeAllConnections();
      await new Promise<void>((resolve, reject) => pinFixtureServer?.close(error => error ? reject(error) : resolve()));
      pinFixtureServer = undefined;
      assert.deepEqual(await successful('PINNING_CONFIG'), {endpoint: null, configured: false});
      assert.equal(await popup.locator('#pinning-token').inputValue(), '');
      assert.equal(publicRequests.length, beforePinningRequests, 'Configuration does not contact any service');
      await activate(popup, '#manage');
      await popup.waitForFunction(() => document.querySelectorAll('#library-list .item').length === 2);
      await activate(popup, '#done');
      await popup.waitForFunction(() => document.querySelectorAll('#library-list .item').length === 1);
      await browser().setOffline(true);
      await activate(popup, '#browse');
      await popup.waitForFunction(() => document.querySelector('#status')?.classList.contains('error'));
      assert.equal(await popup.locator('#browse').isDisabled(), false);
      await browser().setOffline(false);
      return ['Only current URL copies appear by default; tracker parameters ignored', 'Manage exposes full archive and Done restores page scope', 'One visible keyboard lookup reports recoverable offline failure'];
    }
  },
  {
    name: 'Unsupported browser pages disable capture',
    async run() {
      await seededSave({ title: 'Previously saved article' });
      const page = await browser().newPage();
      await page.goto('about:blank');
      await page.bringToFront();
      await popup.reload();
      await popup.locator('#domain').waitFor({ state: 'hidden' });
      assert.equal(await popup.locator('#capture').isDisabled(), true);
      assert.equal(await popup.locator('#browse').isDisabled(), true);
      assert.equal(await popup.locator('#page-title').textContent(), 'Open an article to preserve it.');
      assert.equal(await popup.locator('#library-view').isVisible(), false);
      await activate(popup, '#manage');
      await popup.waitForFunction(() => document.querySelector('#library-title')?.textContent === 'Your archive'
        && document.querySelectorAll('#library-list .item').length === 1);
      assert.equal(await popup.locator('#library-view').isVisible(), true);
      assert.equal(await popup.locator('#library-title').textContent(), 'Your archive');
      assert.equal(await popup.locator('#library-list .item').count(), 1);
      await activate(popup, '#done');
      assert.equal(await popup.locator('#library-view').isVisible(), false);
      assert.equal(await popup.locator('#options > summary').evaluate(element => element === document.activeElement), true);
      await activate(popup, '#manage');
      await activate(popup, '#clear');
      await popup.waitForFunction(() => document.querySelector('#status')?.textContent?.includes('Saved copies removed.'));
      assert.equal(await popup.locator('#library-view').isVisible(), false);
      return ['Unsupported pages show one instruction with disabled page actions', 'Manage remains accessible and Done restores the uncluttered unsupported-page state'];
    }
  },
  {
    name: 'Actual local article capture opens safe image preview',
    async run() {
      const review = await capture();
      await review.waitForFunction(
        () => document.querySelector<HTMLImageElement>('#article img')?.naturalWidth === 128
      );
      assert.ok(
        (await review.locator('#article').textContent() || '').length >= 1000
      );
      assert.equal(
        await review.locator('#article img[src^="http"]').count(),
        0
      );
      return ['Actual content-script extraction', 'Visible inline WebP'];
    }
  },
  {
    name: 'Private save and offline reading retain the image',
    async run() {
      const source = await browser().newPage();
      await source.goto(origin + '/article');
      await source.bringToFront();
      await popup.reload();
      await popup.waitForFunction(() => document.querySelector<HTMLInputElement>('#capture')?.disabled === false);
      const opened = browser().waitForEvent('page');
      await activate(popup, '#capture');
      const savedReader = await opened;
      await waitForReader(savedReader);
      assert.equal(await savedReader.locator('#review-controls').count(), 0, 'One Save action opens the reader without a preview step');
      assert.equal(await savedReader.locator('#copy-label').textContent() || '', 'Saved copy');
      await browser().setOffline(true);
      const reading = await readSaved();
      await reading.waitForFunction(
        () => document.querySelector<HTMLImageElement>('#article img')?.naturalWidth === 128
      );
      assert.equal(await reading.locator('#ratings').isVisible(), false);
      assert.deepEqual(
        publicRequests,
        [],
        'Private capture and reading do not contact a public provider'
      );
      assert.equal(await reading.locator('#preserve-ipfs').isVisible(), true);
      await activate(reading, '#preserve-ipfs');
      await reading.waitForFunction(() => document.querySelector('#ipfs-status')?.classList.contains('error'));
      assert.equal(await reading.locator('#preserve-ipfs').isDisabled(), false);
      assert.ok((await reading.locator('#article').textContent() || '').length >= 1000);
      assert.equal(await reading.locator('#ipfs-setup').count(), 0, 'No desktop setup or local-node permission is required');
      await browser().setOffline(false);
      return [
        'Private copy readable offline',
        'Private copies have no public rating controls',
        'Explicit browser sharing failure retains the readable local copy',
        'Browser-only sharing has no desktop setup panel'
      ];
    }
  },
  {
    name: 'Image overflow blocks saves until explicit text-only choice',
    async run() {
      const review = await capture('/overflow', 'capture');
      assert.equal(await review.locator('#save').isDisabled(), true);
      assert.equal(await review.locator('#share').isDisabled(), true);
      assert.match(
        await review.locator('#status').textContent() || '',
        /image budget/i
      );
      await review.locator('#review-controls summary').focus();
      await review.keyboard.press('Tab');
      assert.equal(
        await review.evaluate(() => document.activeElement?.id),
        'text-only'
      );
      await review.keyboard.press('Space');
      assert.equal(await review.locator('#article img').count(), 0);
      assert.ok(await review.locator('#article p').count() >= 2, 'Text-only preview retains separate paragraphs');
      await activate(review, '#save');
      await waitForReader(review);
      const reading = await readSaved();
      assert.equal(await reading.locator('#article img').count(), 0);
      assert.ok(await reading.locator('#article p').count() >= 2, 'Saved text-only copy retains separate paragraphs');
      assert.ok(
        (await reading.locator('#article').textContent() || '').length >= 1000
      );
      return [
        'Actual11-image capture preserves overflow flags',
        'Text-only is the next keyboard stop and restores saving'
      ];
    }
  },
  {
    name: 'Discard removes a preview without caching',
    async run() {
      const review = await capture();
      const id = new URL(review.url()).searchParams.get('id');
      await activate(review, '#discard');
      await review.getByText(/Preview discarded/).waitFor();
      assert.equal(await review.evaluate(() => document.activeElement?.id), 'status');
      assert.equal(await review.locator('#status').getAttribute('role'), 'status');
      assert.equal((await call('DRAFT', { id })).ok, false);
      assert.deepEqual(await successful('LIBRARY'), []);
      return ['Discard leaves no draft or saved article'];
    }
  },
  {
    name: 'Short copies remain private and cannot be shared',
    async run() {
      const { page } = await reviewDraft({ html: `<p>${prose.repeat(2)}</p>` });
      await activate(page, '#share');
      await page.waitForFunction(() =>
        document.querySelector('#status')?.classList.contains('error')
      );
      assert.match(await page.locator('#status').textContent() || '', /too short or incomplete to share/);
      assert.equal((await successful('LIBRARY'))[0]?.shared, false);
      assert.deepEqual(await successful('LOCAL_CATALOG', { url: origin + '/article' }), []);
      return [
        'Short body rejected for Popular',
        'Local copy retained with clear explanation'
      ];
    }
  },
  {
    name: 'Empty source reports a capture error and recovers controls',
    async run() {
      const source = await browser().newPage();
      await source.goto(origin + '/empty');
      await source.bringToFront();
      await popup.reload();
          await popup.waitForFunction(
        () => document.querySelector<HTMLInputElement>('#capture')?.disabled === false
      );
      await activate(popup, '#capture');
      await popup.waitForFunction(() =>
        document.querySelector('#status')?.classList.contains('error')
      );
      assert.match(
        await popup.locator('#status').textContent() || '',
        /article|text/i
      );
      assert.equal(await popup.locator('#capture').isDisabled(), false);
      return ['No phantom article', 'Error leaves capture usable'];
    }
  },
  {
    name: 'Missing previews and removed records explain recovery',
    async run() {
      const review = await browser().newPage();
      await review.goto(`${base}/review.html?id=missing`);
      await review.waitForFunction(() =>
        document.querySelector('#status')?.classList.contains('error')
      );
      assert.match(
        await review.locator('#status').textContent() || '',
        /expired|Capture/i
      );
      const reader = await browser().newPage();
      await reader.goto(`${base}/reader.html?id=${'0'.repeat(64)}`);
      await reader.waitForFunction(() =>
        document.querySelector('#status')?.classList.contains('error')
      );
      assert.match(
        await reader.locator('#status').textContent() || '',
        /removed|capture/i
      );
      return ['Both missing-state pages explain next action'];
    }
  },
  {
    name: 'Malicious markup and remote resources remain inert',
    async run() {
      const html = `${content}<script>document.body.dataset.poison='yes'</script><iframe src="https://example.org/evil"></iframe><img src="https://example.org/tracker" onerror="document.body.dataset.poison='yes'"><a href="javascript:alert(1)">unsafe link</a>`;
      const { page } = await reviewDraft({ html });
      assert.equal(
        await page
          .locator(
            '#article script,#article iframe,#article img[src^="http"],#article [onerror],#article a[href^="javascript:"]'
          )
          .count(),
        0
      );
      assert.equal(
        await page.evaluate(() => document.body.dataset.poison),
        undefined
      );
      await activate(page, '#save');
      await waitForReader(page);
      const reader = await readSaved();
      assert.equal(
        await reader
          .locator('#article script,#article iframe,#article img[src^="http"]')
          .count(),
        0
      );
      return [
        'Sanitized preview and retained reader',
        'No executable or remote image content'
      ];
    }
  },
  {
    name: 'Long title and wide table work on narrow keyboard UI',
    async run() {
      const title = 'Original long fixture title '.repeat(17);
      const html =
        content +
        '<table><tbody><tr>' +
        '<td>VeryLongColumnHeadingAndValue</td>'.repeat(16) +
        '</tr></tbody></table>';
      const { page } = await reviewDraft({ title, html });
      await page.setViewportSize({ width: 360, height: 800 });
      await page.emulateMedia({ colorScheme: 'dark' });
      assert.equal(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth
        ),
        true
      );
      assert.equal(
        await page.locator('#article table').getAttribute('tabindex'),
        '0'
      );
      await activate(page, '#save');
      await waitForReader(page);
      return [
        'No document overflow at360px',
        'Table and save remain keyboard accessible'
      ];
    }
  },
  {
    name: 'Duplicate share operations stay bounded when offline',
    async run() {
      const id = await draft({ title: 'Original pending fixture' });
      await browser().setOffline(true);
      record('Two explicit SAVE requests exercise overlapping operation state');
      const outcomes = await Promise.all([
        call('SAVE', { id, share: true }),
        call('SAVE', { id, share: true })
      ]);
      assert.ok(outcomes.some((result) => result.ok && result.data.shareError));
      const records = await successful('LIBRARY');
      assert.equal(records.length, 1);
      assert.equal(records[0]?.pendingShare, true);
      pendingHash = records[0]?.contentHash;
      return [
        'One retained pending copy',
        'No unbounded duplicate operation or false public success'
      ];
    }
  },
  {
    name: 'Pending share retry preserves local recovery on network failure',
    reset: false,
    async run() {
      await browser().setOffline(true);
      await popup.reload();
      await activate(popup, '#manage');
      await popup.getByRole('button', { name: 'Retry sharing' }).waitFor();
      await activate(popup, '#library-list .item-actions button:first-child');
      await popup.waitForFunction(() =>
        document.querySelector('#status')?.classList.contains('error')
      );
      assert.equal((await successful('LIBRARY'))[0]?.pendingShare, true);
      assert.equal(
        await popup.getByRole('button', { name: 'Retry sharing' }).isDisabled(),
        false
      );
      return ['Retry fails honestly and stays recoverable'];
    }
  },
  {
    name: 'Cancel pending sharing keeps the local copy',
    reset: false,
    async run() {
      await popup.getByRole('button', { name: 'Cancel sharing' }).focus();
      await popup.keyboard.press('Enter');
      await popup.waitForFunction(() =>
        /canceled/.test(document.querySelector('#status')?.textContent || '')
      );
      const records = await successful('LIBRARY');
      assert.equal(records.length, 1);
      assert.equal(records[0]?.pendingShare, false);
      assert.equal(records[0]?.contentHash, pendingHash);
      assert.match(
        await popup.locator('#status').textContent() || '',
        /may still be public/
      );
      return [
        'Cancellation preserves local bytes and warns about public retention'
      ];
    }
  },
  {
    name: 'Unified archive count and byte limits evict old unprotected copies',
    async run() {
      const pending = await seededSave({title: 'Protected pending count fixture'});
      await markPendingFixture(pending.copyId ?? pending.contentHash);
      for (let index = 0; index < 201; index++)
        await seededSave({ title: `Original count fixture ${index}` });
      const records = await successful('LIBRARY');
      assert.equal(records.length, 200);
      assert.equal(records.some(record => record.id === pending.copyId && record.pendingShare), true);
      assert.equal(
        records.some((record) => record.title === 'Original count fixture 0'),
        false
      );
      await successful('CLEAR');
      for (let index = 0; index < 18; index++) {
        const copy = await seededSave({
          title: `Original byte fixture ${index}`,
          html: `<p>${'Original bounded test prose. '.repeat(70_000)}</p>`
        });
        if (index === 0) await markPendingFixture(copy.copyId ?? copy.contentHash);
      }
      const large = await successful('LIBRARY');
      assert.ok(large.length < 18 && large.length > 1);
      assert.equal(large.some(record => record.title === 'Original byte fixture 0' && record.pendingShare), true);
      assert.equal(
        large.some((record) => record.title === 'Original byte fixture 1'),
        false
      );
      return [
        'Combined200-record quota enforced while pending file survives',
        'Combined32MiB quota evicts oldest unprotected whole files'
      ];
    }
  },
  {
    name: 'Offline current-page lookup reports failure and restores its action',
    async run() {
      const source = await browser().newPage();
      await source.goto(origin + '/article');
      await source.bringToFront();
      await popup.reload();
      await popup.waitForFunction(() => document.querySelector<HTMLButtonElement>('#browse')?.disabled === false);
      await browser().setOffline(true);
      await activate(popup, '#browse');
      await popup.waitForFunction(() =>
        document.querySelector('#status')?.classList.contains('error')
      );
      assert.match(
        await popup.locator('#status').textContent() || '',
        /relay|connect|network/i
      );
      assert.equal(await popup.locator('#browse').isDisabled(), false);
      assert.equal(await popup.locator('#catalog-list .item').count(), 0);
      return ['No metadata-only cards', 'Clear recoverable network error'];
    }
  },
  {
    name: 'Offline rating refresh shows an error without losing the readable copy',
    async run() {
      const saved = await seededSave({
        title: 'Original rating-state fixture'
      });
      record(
        'Seed only shared-reader-facing status in disposable writer IDB for offline-rating UI; no publication claim'
      );
      await popup.evaluate(
        (hash) =>
          new Promise<void>((resolve, reject) => {
            const request = indexedDB.open('emberpage-articles-v1', 1);
            request.onerror = () => reject(request.error || new Error('Fixture database could not open.'));
            request.onsuccess = () => {
              const db = request.result,
                transaction = db.transaction('records', 'readwrite'),
                store = transaction.objectStore('records');
              const read = store.get(hash);
              read.onsuccess = () => {
                const record: unknown = read.result;
                if (!record || typeof record !== 'object') { transaction.abort(); return; }
                store.put({ ...record, shared: true });
              };
              transaction.oncomplete = () => {
                db.close();
                resolve();
              };
              transaction.onabort = () => reject(transaction.error || new Error('Fixture transaction aborted.'));
            };
          }),
        saved.copyId ?? saved.contentHash
      );
      await browser().setOffline(true);
      const reading = await readSaved();
      assert.equal(await reading.locator('#helpful').isVisible(), true, 'Shared readers expose Helpful without opening options');
      await activate(reading, '#refresh-ratings');
      await reading.waitForFunction(() =>
        document.querySelector('#status')?.classList.contains('error')
      );
      assert.ok(
        (await reading.locator('#article').textContent() || '').length >= 1000
      );
      assert.equal(
        await reading.locator('#refresh-ratings').isDisabled(),
        false
      );
      await activate(reading, '#helpful');
      await reading.waitForFunction(() =>
        document.querySelector('#status')?.classList.contains('error')
      );
      assert.doesNotMatch(
        await reading.locator('#status').textContent() || '',
        /Rating sent/
      );
      await browser().setOffline(false);
      assert.equal(new URL(reading.url()).searchParams.has('selected'), false, 'Selected-open intent is removed before reader rendering');
      assert.equal(await successful('CONTRIBUTION_POLICY'), false, 'Legacy mesh state does not enable future selected copies');
      record('Native global opt-in/off with keyboard. AUTO RPC rejection below is synthetic; it checks readable DOM before replying and sends no PIN/listing.');
      await activate(popup, '#options > summary');
      for (const colorScheme of ['light', 'dark'] as const) {
        await popup.emulateMedia({colorScheme});
        await popup.screenshot({path: `artifacts/selected-contribution-off-${colorScheme}.png`, fullPage: true});
      }
      await popup.locator('#selected-contribution').focus();
      await popup.keyboard.press('Space');
      await popup.getByText('Selected public copies will contribute when you open them. Private saves stay private.', {exact: true}).waitFor();
      for (const colorScheme of ['light', 'dark'] as const) {
        await popup.emulateMedia({colorScheme});
        await popup.screenshot({path: `artifacts/selected-contribution-on-${colorScheme}.png`, fullPage: true});
      }
      await popup.emulateMedia({colorScheme: 'light'});
      assert.equal(await successful('CONTRIBUTION_POLICY'), true);
      await browser().addInitScript(() => {
        if (!location.pathname.endsWith('/reader.html')) return;
        Reflect.set(window, '__emberAutomaticCalls', 0);
        Reflect.set(window, '__emberAutomaticCancels', 0);
        const original = chrome.runtime.sendMessage.bind(chrome.runtime);
        Object.defineProperty(chrome.runtime, 'sendMessage', {configurable: true, value(message: {action?: string}) {
          if (message.action === 'CANCEL_AUTO') Reflect.set(window, '__emberAutomaticCancels', Number(Reflect.get(window, '__emberAutomaticCancels')) + 1);
          if (message.action === 'AUTO_CONTRIBUTE') {
            Reflect.set(window, '__emberAutomaticCalls', Number(Reflect.get(window, '__emberAutomaticCalls')) + 1);
            if ((document.querySelector('#article')?.textContent?.length ?? 0) < 1000) throw new Error('Automatic contribution ran before readable rendering');
            return new Promise((resolve, reject) => {Reflect.set(window, '__emberFinishAuto', {resolve, reject});});
          }
          return original(message);
        }});
      });
      const autoReader = await readSaved();
      await autoReader.waitForFunction(() => Reflect.has(window, '__emberFinishAuto'));
      await activate(autoReader, '#article-options > summary');
      await autoReader.locator('#source').focus();
      await autoReader.evaluate(() => window.scrollTo(0, 400));
      const beforeAutoErrorAnchor = await autoReader.locator('#article').evaluate(node => node.getBoundingClientRect().top);
      await autoReader.evaluate(() => {
        const completion = Reflect.get(window, '__emberFinishAuto') as {reject(error: Error): void};
        completion.reject(new Error('Synthetic automatic RPC rejected'));
      });
      await autoReader.getByText('Synthetic automatic RPC rejected Your local copy is still available.', {exact: true}).waitFor();
      assert.equal(await autoReader.locator('#preserve-ipfs').isDisabled(), false, 'Rejected automatic request leaves explicit retry available');
      assert.equal(await autoReader.evaluate(() => document.activeElement?.id), 'source', 'Automatic error does not steal reader focus');
      assert.ok(Math.abs(await autoReader.locator('#article').evaluate(node => node.getBoundingClientRect().top) - beforeAutoErrorAnchor) <= 1, 'Automatic error preserves the article viewport anchor');
      assert.equal(new URL(autoReader.url()).searchParams.has('selected'), false);
      assert.equal(await autoReader.evaluate(() => Number(Reflect.get(window, '__emberAutomaticCalls'))), 1);
      await autoReader.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')));
      assert.equal(await autoReader.evaluate(() => Number(Reflect.get(window, '__emberAutomaticCancels'))), 0, 'Completed failed automatic request clears its pagehide cancellation flag');
      await autoReader.screenshot({path: 'artifacts/reader-auto-recovery.png', fullPage: true});
      await autoReader.reload();
      await autoReader.waitForFunction(() => (document.querySelector('#article')?.textContent?.length ?? 0) > 1000);
      assert.equal(await autoReader.evaluate(() => Number(Reflect.get(window, '__emberAutomaticCalls'))), 0, 'Reload never repeats selected-open contribution');
      record('Synthetic delayed AUTO success also preserves reader focus and scroll; no public PIN/listing.');
      const successfulAutoReader = await readSaved();
      await successfulAutoReader.waitForFunction(() => Reflect.has(window, '__emberFinishAuto'));
      await activate(successfulAutoReader, '#article-options > summary');
      await successfulAutoReader.locator('#source').focus();
      await successfulAutoReader.evaluate(() => window.scrollTo(0, 400));
      const beforeAutoSuccessAnchor = await successfulAutoReader.locator('#article').evaluate(node => node.getBoundingClientRect().top);
      await successfulAutoReader.evaluate(() => {
        const completion = Reflect.get(window, '__emberFinishAuto') as {resolve(value: unknown): void};
        completion.resolve({ok: true, data: {shared: true, pinned: true, cid: 'bafkreic7i2p4bhkouoidnqnh3ak6lagk3qhcef65qzdgbz735zexp4hu4m'}});
      });
      await successfulAutoReader.getByText('Kept available', {exact: true}).waitFor();
      assert.equal(await successfulAutoReader.evaluate(() => document.activeElement?.id), 'source', 'Automatic success does not steal reader focus');
      assert.ok(Math.abs(await successfulAutoReader.locator('#article').evaluate(node => node.getBoundingClientRect().top) - beforeAutoSuccessAnchor) <= 1, 'Automatic success preserves the article viewport anchor');
      await successfulAutoReader.screenshot({path: 'artifacts/reader-auto-quiet-success.png', fullPage: true});
      await activate(popup, '#options > summary');
      await popup.locator('#selected-contribution').focus();
      await popup.keyboard.press('Space');
      await popup.getByText('Contribution paused. Saved copies stay on this device.', {exact: true}).waitFor();
      assert.equal(await successful('CONTRIBUTION_POLICY'), false);
      record('Synthetic successful CONTRIBUTE reply in this reader only; no PIN or public Nostr listing is sent. STOP/RESET below use real packaged background/offscreen IPC.');
      await reading.evaluate(() => {
        const original = chrome.runtime.sendMessage.bind(chrome.runtime);
        Object.defineProperty(chrome.runtime, 'sendMessage', {configurable: true, value(message: {action?: string}) {
          return message.action === 'CONTRIBUTE'
            ? Promise.resolve({ok: true, data: {shared: true, pinned: true, cid: 'bafkreic7i2p4bhkouoidnqnh3ak6lagk3qhcef65qzdgbz735zexp4hu4m'}})
            : original(message); }});
      });
      for (const action of ['STOP_MESH', 'RESET_CONTRIBUTIONS'] as const) {
        await activate(reading, '#preserve-ipfs');
        await reading.waitForFunction(() => document.querySelector<HTMLButtonElement>('#preserve-ipfs')?.textContent === 'Kept available');
        assert.equal(await reading.locator('#preserve-ipfs').isDisabled(), true);
        await successful(action);
        await reading.getByText('Contribution stopped. Your local copy is still available.', {exact: true}).waitFor();
        assert.equal(await reading.locator('#preserve-ipfs').isDisabled(), false);
        assert.equal(await reading.locator('#preserve-ipfs').textContent(), 'Keep available');
        assert.ok((await reading.locator('#article').textContent() || '').length >= 1000);
      }
      record('Native per-file STOP_FILE persists an OFF tombstone without deleting article bytes or publishing.');
      await activate(reading, '#stop-file');
      await reading.getByText('Contribution is off for this file. Your saved article stays. Choose the sharing action to enable it again.', {exact: true}).waitFor();
      assert.equal(await reading.locator('#preserve-ipfs').isDisabled(), false);
      assert.ok((await reading.locator('#article').textContent() || '').length >= 1000);
      const reopened = await browser().newPage();
      await reopened.goto(reading.url());
      await reopened.waitForFunction(() => document.querySelector<HTMLButtonElement>('#preserve-ipfs')?.disabled === false);
      assert.equal(await reopened.locator('#preserve-ipfs').textContent(), 'Keep available');
      assert.match(await reopened.locator('#ipfs-status').textContent() || '', /off for this file/);
      assert.doesNotMatch(await reopened.locator('#ipfs-status').textContent() || '', /contributes while running/);
      await reading.screenshot({path: 'artifacts/reader-reset-live.png', fullPage: true});
      const other = await seededSave({title: 'Unrelated live reader'});
      const otherReader = await browser().newPage();
      await otherReader.goto(`${base}/reader.html?id=${other.contentHash}`);
      await otherReader.waitForFunction(() => document.querySelector<HTMLButtonElement>('#preserve-ipfs')?.disabled === false);
      await successful('DELETE', {id: saved.copyId ?? saved.contentHash, source: 'article'});
      await reading.getByText('Copy removed', {exact: true}).waitFor();
      assert.equal(await reading.locator('#preserve-ipfs').isDisabled(), true);
      assert.equal(await otherReader.locator('#preserve-ipfs').isDisabled(), false, 'Targeted removal leaves unrelated reader untouched');
      assert.equal(await otherReader.locator('#preserve-ipfs').textContent(), 'Share on IPFS');
      assert.equal(await otherReader.locator('#stop-file').isVisible(), false, 'Never-shared private copy does not imply contribution');
      record('Synthetic partial CONTRIBUTE reply: pinned locally, publication rejected; no public write. Stop must remain available.');
      await otherReader.evaluate(() => {
        const original = chrome.runtime.sendMessage.bind(chrome.runtime);
        Object.defineProperty(chrome.runtime, 'sendMessage', {configurable: true, value(message: {action?: string}) {
          return message.action === 'CONTRIBUTE'
            ? Promise.resolve({ok: true, data: {shared: false, pinned: true, shareError: 'Synthetic publication rejected'}})
            : original(message); }});
      });
      await activate(otherReader, '#preserve-ipfs');
      await otherReader.getByText('Retry sharing', {exact: true}).waitFor();
      assert.equal(await otherReader.locator('#stop-file').isVisible(), true, 'Unlisted explicit pin remains stoppable');
      await activate(otherReader, '#stop-file');
      await otherReader.getByText('Contribution is off for this file. Your saved article stays. Choose the sharing action to enable it again.', {exact: true}).waitFor();
      assert.equal(await otherReader.locator('#preserve-ipfs').textContent(), 'Share on IPFS');

      await successful('CLEAR');
      await otherReader.getByText('Copy removed', {exact: true}).waitFor();
      assert.equal(await otherReader.locator('#preserve-ipfs').isDisabled(), true);
      assert.match(await otherReader.locator('#ipfs-status').textContent() || '', /open article remains readable/);
      assert.ok((await otherReader.locator('#article').textContent() || '').length >= 1000);
      await otherReader.screenshot({path: 'artifacts/reader-cleared-live.png', fullPage: true});
      return ['Refresh and vote fail clearly', 'Local body remains readable', 'Synthetic share success is invalidated by native Pause and Reset without reader reload; reopened shared reader remains neutral'];
    }
  },
  {
    name: 'Saved removal and clear update the library',
    async run() {
      await seededSave({ title: 'Original removal fixture' });
      const downloaded = await seededSave({ title: 'Original clear fixture' });
      const before = await popup.evaluate(async id => {
        const archive = await new Promise<IDBDatabase>((resolve, reject) => {
          const request = indexedDB.open('emberpage-articles-v1', 1);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error ?? new Error('Fixture archive failed'));
        });
        const copy = await new Promise<Record<string, unknown>>((resolve, reject) => {
          const tx = archive.transaction('records', 'readwrite'), store = tx.objectStore('records'), request = store.get(id);
          let value: Record<string, unknown>;
          request.onsuccess = () => {value = request.result as Record<string, unknown>; store.put({...value, shared: true, pendingShare: true, meshRetained: true});};
          tx.oncomplete = () => resolve(value);
          tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('Fixture archive write failed'));
        });
        archive.close();
        for (const [name, store, keyPath, value, key] of [
          ['emberpage-mesh-blocks-v1', 'emberpage-mesh-blocks-v1', undefined, new Uint8Array([9]), 'damaged-block-key'],
          ['emberpage-mesh-node-v1', 'emberpage-mesh-node-v1', undefined, new Uint8Array([9]), '/damaged-pin'],
          ['emberpage-mesh-read-budget-v1', 'records', 'id', {id: 'reads', windowStartedAt: Date.now(), availableAt: Date.now(), usedBytes: 64 * 1024 * 1024}, undefined],
          ['emberpage-ipfs-shares-v2', 'records', 'contentHash', {...copy, bytes: undefined, pinned: true, routes: [], cid: 'invalid-fixture'}, undefined]
        ] as const) {
          const db = await new Promise<IDBDatabase>((resolve, reject) => {
            const request = indexedDB.open(name, 1);
            request.onupgradeneeded = () => request.result.createObjectStore(store, keyPath ? {keyPath} : undefined);
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error ?? new Error('Fixture database failed'));
          });
          await new Promise<void>((resolve, reject) => {
            const tx = db.transaction(store, 'readwrite'); tx.objectStore(store).put(value, key);
            tx.oncomplete = () => resolve(); tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('Fixture derived-store write failed'));
          }); db.close();
        }
        const identity = await chrome.storage.local.get('emberpageSigningKey');
        if (!identity.emberpageSigningKey) await chrome.storage.local.set({emberpageSigningKey: '1'.repeat(64)});
        return {identity: identity.emberpageSigningKey || '1'.repeat(64), downloadedBytes: Array.from(copy.bytes as Uint8Array)};
      }, downloaded.copyId ?? downloaded.contentHash);
      const libraryBefore = await successful('LIBRARY');
      const bodiesBefore = await Promise.all(libraryBefore.map(record => successful('READ', {id: record.id})));
      await activate(popup, '#reset-contributions > summary');
      assert.match(await popup.locator('#reset-contributions').textContent() || '', /saved articles and identity stay/);
      await activate(popup, '#cancel-reset');
      assert.equal(await popup.locator('#reset-contributions').getAttribute('open'), null);
      assert.deepEqual(await successful('LIBRARY'), libraryBefore, 'Cancel does not reset any state');
      await activate(popup, '#reset-contributions > summary');
      for (const colorScheme of ['light', 'dark'] as const) {
        await popup.emulateMedia({colorScheme});
        await popup.screenshot({path: `artifacts/reset-confirmation-${colorScheme}.png`, fullPage: true});
      }
      await popup.evaluate(async () => {
        const held = await new Promise<IDBDatabase>((resolve, reject) => {const request = indexedDB.open('emberpage-mesh-blocks-v1'); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error ?? new Error('Fixture hold failed'));});
        Reflect.set(window, '__emberResetHeldDatabase', held);
      });
      await activate(popup, '#confirm-reset');
      try {
        await popup.waitForFunction(() => document.querySelector<HTMLButtonElement>('#cancel-reset')?.disabled === true);
        assert.equal(await popup.locator('#confirm-reset').isDisabled(), true);
        assert.equal(await popup.locator('#cancel-reset').isDisabled(), true);
        await popup.locator('#cancel-reset').evaluate(node => {if (node instanceof HTMLButtonElement) node.click();});
        assert.notEqual(await popup.locator('#reset-contributions').getAttribute('open'), null, 'Disabled Cancel does not conceal an in-progress reset');
      } finally {
        await popup.evaluate(() => {const held: unknown = Reflect.get(window, '__emberResetHeldDatabase'); if (held instanceof IDBDatabase) held.close(); Reflect.deleteProperty(window, '__emberResetHeldDatabase');});
      }
      await popup.getByText('Contributions reset. Your saved articles stay on this device. Public copies elsewhere remain.', {exact: true}).waitFor();
      assert.equal(await popup.locator('#options > summary').evaluate(node => node === document.activeElement), true);
      const libraryAfter = await successful('LIBRARY');
      assert.deepEqual(libraryAfter.map(({pendingShare: _pending, ...record}) => record), libraryBefore.map(({pendingShare: _pending, ...record}) => record));
      assert.ok(libraryAfter.every(record => !record.pendingShare));
      const bodiesAfter = await Promise.all(libraryAfter.map(record => successful('READ', {id: record.id})));
      assert.ok(bodiesBefore.some(record => record.retained === true), 'Reset fixture includes a retained contribution');
      assert.ok(bodiesAfter.every(record => record.retained === false), 'Reset releases retained contribution intent');
      assert.deepEqual(bodiesAfter.map(({retained: _retained, ...record}) => record), bodiesBefore.map(({retained: _retained, ...record}) => record), 'Reset preserves readable article bodies, historical shared status and per-file preferences');
      const preserved = await popup.evaluate(async id => {
        const [readerValue, budgetValue, receipt] = await Promise.all([
          ['emberpage-articles-v1', id] as const, ['emberpage-mesh-read-budget-v1', 'reads'] as const, ['emberpage-ipfs-shares-v2', undefined] as const
        ].map(async ([name, key]) => {
          const db = await new Promise<IDBDatabase>((resolve, reject) => {const request = indexedDB.open(name); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error ?? new Error('Fixture read failed'));});
          try {return await new Promise<unknown>((resolve, reject) => {const tx = db.transaction('records'), request = key === undefined ? tx.objectStore('records').getAll() : tx.objectStore('records').get(key); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error ?? new Error('Fixture record read failed'));});}
          finally {db.close();}
        }));
        const reader = readerValue as {bytes: Uint8Array; meshRetained: boolean};
        const budget = budgetValue as {usedBytes: number};
        const identity = await chrome.storage.local.get('emberpageSigningKey');
        const names = (await indexedDB.databases()).map(db => db.name);
        return {identity: identity.emberpageSigningKey, bytes: Array.from(reader.bytes), meshRetained: reader.meshRetained,
          usedBytes: budget.usedBytes, noReceipt: Array.isArray(receipt) && receipt.length === 0,
          noMeshStores: !names.includes('emberpage-mesh-blocks-v1') && !names.includes('emberpage-mesh-node-v1')};
      }, downloaded.copyId ?? downloaded.contentHash);
      assert.ok(preserved.identity === before.identity, 'Reset preserves the Nostr identity');
      assert.deepEqual(preserved.bytes, before.downloadedBytes);
      assert.equal(preserved.meshRetained, false);
      assert.equal(preserved.usedBytes, 64 * 1024 * 1024);
      assert.equal(preserved.noReceipt, true);
      assert.equal(preserved.noMeshStores, true);
      record('Keyboard reset/cancel keeps private and downloaded bodies, identity and traffic quota; clears damaged derived mesh stores and pending receipts.');
      await activate(popup, '#manage');
      await popup.locator('#library-list .item').first().waitFor();
      await popup
        .getByRole('button', { name: /^Remove / })
        .first()
        .focus();
      await popup.keyboard.press('Enter');
      await popup.waitForFunction(
        () => document.querySelectorAll('#library-list .item').length === 1
      );
      const focusAfterRemove = await popup.evaluate(() => ({
        tag: document.activeElement?.tagName,
        id: document.activeElement?.id
      }));
      record('Focus after removal: ' + JSON.stringify(focusAfterRemove));
      await activate(popup, '#clear');
      await popup.getByText('Saved copies removed. Public copies may still be available.', { exact: true }).waitFor();
      assert.equal(await popup.locator('#library-view').isVisible(), false);
      const focusAfterClear = await popup.evaluate(() => ({
        tag: document.activeElement?.tagName,
        id: document.activeElement?.id
      }));
      record('Focus after clear: ' + JSON.stringify(focusAfterClear));
      assert.deepEqual(await successful('LIBRARY'), []);
      assert.notEqual(focusAfterRemove.tag, 'BODY', 'Removing a row preserves keyboard focus');
      assert.equal(focusAfterClear.tag, 'SUMMARY', 'Clearing rows focuses visible Options');
      assert.equal(await popup.locator('#options > summary').evaluate(node => node === document.activeElement), true);
      return [
        'Removal and clear reflect actual local storage',
        'Focus observations are recorded for final audit'
      ];
    }
  },
  {
    name: 'Dashboard navigation and rolling trends stay metadata-only',
    async run() {
      const store = new AggregatorStore();
      const calls: string[] = [];
      const server = createAggregatorServer({
        store,
        directory: {
          queryListings() {
            calls.push('listing');
            return Promise.resolve({records: [], diagnostics: {received: 0, accepted: 0, rejected: 0, duplicates: 0}});
          },
          queryVotes() {
            calls.push('rating');
            return Promise.resolve({records: [], diagnostics: {received: 0, accepted: 0, rejected: 0, duplicates: 0}});
          }
        }
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const url = 'https://example.org/original-dashboard-fixture',
        now = Date.now();
      try {
        await store.commitMetadata(
          [
            {
              id: 'a'.repeat(64),
              pubkey: 'b'.repeat(64),
              url,
              urlHash: await hashUrl(url),
              contentHash: 'c'.repeat(64),
              blobHash: 'd'.repeat(64),
              size: 5000,
              title: 'Original dashboard metadata fixture',
              byline: 'Synthetic test',
              capturedAt: now,
              createdAt: now,
              routes: [`${PUBLIC_BOOTSTRAP_ROUTES[0]}/p2p-circuit/webrtc/p2p/QmNnooDu7bfjPFoTZYxMNLWUQJyrVwtbZg5gBMjTezGAJN`], cid: 'bafkreic7i2p4bhkouoidnqnh3ak6lagk3qhcef65qzdgbz735zexp4hu4m'
            }
          ],
          []
        );
        store.appendEvent({
          action: 'TEST_DRIVE',
          kind: 'storage',
          outcome: 'success',
          details: { entries: 1 }
        });
        const page = await browser().newPage();
        const address = server.address();
        assert.ok(address && typeof address === 'object');
        await page.goto(`http://127.0.0.1:${address.port}`);
        await page.locator('#article-list .article-row').waitFor();
        for (const view of ['activity', 'storage', 'articles']) {
          await activate(page, `[data-view="${view}"]`);
          assert.equal(await page.locator(`#${view}-view`).isVisible(), true);
        }
        assert.equal(await page.locator('#trend-list > div').count(), 7);
        await page.setViewportSize({ width: 360, height: 800 });
        assert.equal(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth
          ),
          true
        );
        assert.deepEqual(calls, [], 'Navigation never queries the directory');
        return [
          'Actual localhost dashboard',
          'Seven trend buckets and narrow navigation',
          'No article body or public network activity'
        ];
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        store.close();
      }
    }
  }
];
assert.equal(scenarios.length, 20);
async function logResults() {
  const rows = results.map(
    (result) =>
      `## ${result.number}. ${result.name}\n\n- Timestamp: ${result.startedAt}\n- Duration: ${result.durationMs}ms\n- Result: **${result.passed ? 'PASS' : 'FAIL'}**${result.error ? '\n- Failure: ' + result.error : ''}\n- Actions: ${result.actions.join('; ') || 'None (initial state)'}\n- Assertions: ${result.assertions.join('; ') || 'Stopped at the recorded failure'}\n- Evidence: ${result.evidence ? '`' + result.evidence + '` (local generated artifact)' : 'No screenshot available'}\n`
  );
  await writeFile(
    'artifacts/TEST-DRIVE.md',
    priorLog +
      (priorLog ? '\n---\n\n' : '') +
      (recheck.length
        ? priorLog.includes('# Final audit')
          ? '## Focused recheck run ' +
            runStamp +
            '\n\nBuild background SHA256: '
          : '# Final audit\n\nBuild background SHA256: '
        : '# Twenty sequential browser test drives\n\nBuild background SHA256: ') +
      buildHash +
      '\n\n' +
      'Actual built MV3 extension in a disposable Chrome profile. Original local fixtures; public DNS is blocked in the disposable browser; no synthetic articles or votes can be published. Localhost fixture permission substitutes the automation toolbar activeTab grant; production CSP is retained. Sealed-draft and status seeding are labeled edge setup, not live publication evidence. No public uploads occur in this suite. Initial failures remain recorded; fixes are rerun separately.\n\n' +
      rows.join('\n').trimEnd() +
      '\n'
  );
  await writeFile(
    recheck.length
      ? `artifacts/test-drive-recheck-${runStamp}.json`
      : 'artifacts/test-drive-results.json',
    JSON.stringify(results, null, 2)
  );
}
if (process.env.RUN_TEST_DRIVES !== '1') {
  console.log(
    scenarios
      .map((scenario, index) => `${index + 1}. ${scenario.name}`)
      .join('\n')
  );
  console.log(
    'Prepared20 scenarios; no browser or network started. Wait for the final UI build before RUN_TEST_DRIVES=1.'
  );
} else {
  buildHash = (await import('node:crypto'))
    .createHash('sha256')
    .update(await readFile('.output/chrome-mv3/background.js'))
    .digest('hex');
  directory = await mkdtemp(join(tmpdir(), 'emberpage-test-drives-'));
  const icon = await readFile('public/icons/icon-128.png');
  fixtureServer = createServer((request, response) => {
    if (request.url === '/image.png') {
      response.writeHead(200, { 'content-type': 'image/png' });
      response.end(icon);
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(
      request.url === '/empty'
        ? '<html><head><title>Empty original fixture</title></head><body></body></html>'
        : `<html><head><title>Original coastal test fixture</title></head><body><article><h1>Original coastal test fixture</h1>${content}<p>Separate concluding observations remain a distinct paragraph in text-only recovery.</p>${'<figure><img src="/image.png" alt="Original fixture illustration"></figure>'.repeat(request.url === '/overflow' ? 11 : 1)}</article></body></html>`
    );
  });
  await new Promise<void>((resolve) => fixtureServer.listen(0, '127.0.0.1', resolve));
  const address = fixtureServer.address();
  assert.ok(address && typeof address === 'object');
  origin = `http://127.0.0.1:${address.port}`;
  try {
    const extension = join(directory, 'extension');
    await cp(resolve('.output/chrome-mv3'), extension, { recursive: true });
    const manifest = {...Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(JSON.parse(
      await readFile(join(extension, 'manifest.json'), 'utf8')
    ))};
    manifest.host_permissions = [origin + '/*'];
    await writeFile(join(extension, 'manifest.json'), JSON.stringify(manifest));
    await writeFile(join(extension, 'migration-fixture.html'), '<!doctype html><title>Disposable legacy archive fixture</title>');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=pin.example.org',
      '-addext', 'subjectAltName=DNS:pin.example.org', '-keyout', join(directory, 'pin.key'), '-out', join(directory, 'pin.crt')], {stdio: 'ignore'});
    const pinCert = new X509Certificate(await readFile(join(directory, 'pin.crt')));
    const fixtureSpki = createHash('sha256').update(pinCert.publicKey.export({type: 'spki', format: 'der'})).digest('base64');
    context = await chromium.launchPersistentContext(
      join(directory, 'profile'),
      {
        headless: true,
        channel: 'chromium',
        executablePath:
          process.env.CHROMIUM_EXECUTABLE || undefined,
        viewport: { width: 420, height: 800 },
        args: [
          `--disable-extensions-except=${extension}`,
          `--load-extension=${extension}`,
          `--ignore-certificate-errors-spki-list=${fixtureSpki}`,
          '--host-resolver-rules=MAP pin.example.org 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost'
        ]
      }
    );
    browser().setDefaultTimeout(20_000);
    browser().on('request', (request) => {
      if (/primal\.net|damus\.io|nos\.lol/.test(request.url())) publicRequests.push(request.url());
    });
    const worker =
      browser().serviceWorkers()[0] ||
      (await browser().waitForEvent('serviceworker'));
    base = worker.url().split('/').slice(0, 3).join('/');
    const legacy = await browser().newPage();
    await legacy.goto(`${base}/migration-fixture.html`);
    const earlier = await encodeArticle({url: 'https://example.org/migration', title: 'Legacy exact snapshots', byline: 'Synthetic fixture', content, capturedAt: Date.now() - 10_000});
    const later = await encodeArticle({...earlier.article, capturedAt: earlier.article.capturedAt + 1000});
    const raw = [earlier, later].map((copy, index) => ({bytes: Array.from(copy.bytes), size: copy.size, blobHash: copy.blobHash, contentHash: copy.contentHash,
      urlHash: copy.urlHash, url: copy.article.url, title: copy.article.title, capturedAt: copy.article.capturedAt, listedAt: copy.article.capturedAt,
      shared: index === 1, pendingShare: index === 0, meshRetained: false, storedAt: copy.article.capturedAt, lastAccessedAt: copy.article.capturedAt}));
    await legacy.evaluate(async rows => {
      for (const [index, name] of ['emberpage-writer-v1', 'emberpage-reader-v1'].entries()) {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {const open = indexedDB.open(name, 1); open.onupgradeneeded = () => open.result.createObjectStore('records', {keyPath: 'contentHash'}); open.onsuccess = () => resolve(open.result); open.onerror = () => reject(open.error ?? new Error('Legacy fixture could not open'));});
        const row = rows[index];
        if (!row) throw new Error('Legacy fixture missing');
        await new Promise<void>((resolve, reject) => {const tx = db.transaction('records', 'readwrite'); tx.objectStore('records').put({...row, bytes: new Uint8Array(row.bytes)}); tx.oncomplete = () => resolve(); tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('Legacy fixture write failed'));});
        db.close();
      }
    }, raw);
    await legacy.close();
    popup = await browser().newPage();
    await popup.goto(`${base}/popup.html`);
    await popup.locator('#app').waitFor({state: 'visible'});
    await popup.locator('#selected-contribution:enabled').waitFor({state: 'attached'});
    const upgraded = await successful('LIBRARY');
    assert.equal(upgraded.length, 2);
    assert.deepEqual(new Set(upgraded.map(row => row.id)), new Set([earlier.blobHash, later.blobHash]));
    assert.equal(upgraded.find(row => row.id === earlier.blobHash)?.shared, false);
    assert.equal(upgraded.find(row => row.id ===later.blobHash)?.pendingShare, false);
    assert.equal((await successful('READ', {id: earlier.blobHash})).article.capturedAt, earlier.article.capturedAt);
    assert.equal((await successful('READ', {id: later.blobHash})).article.capturedAt, later.article.capturedAt);
    await activate(popup, '#manage');
    for (const [index, expected] of upgraded.entries()) {
      const opened = browser().waitForEvent('page');
      await popup.locator('#library-list .item-main').nth(index).focus();
      await popup.keyboard.press('Enter');
      const exactReader = await opened;
      await exactReader.waitForLoadState();
      await exactReader.waitForFunction(() => (document.querySelector('#article')?.textContent?.length ?? 0) > 0);
      assert.equal(new URL(exactReader.url()).searchParams.get('id'), expected.id, 'Manage opens the selected exact file rather than a content-group alias');
      await exactReader.close();
    }
    const oldLink = await browser().newPage();
    await oldLink.goto(`${base}/reader.html?id=${earlier.contentHash}`);
    await oldLink.waitForFunction(() => document.querySelector<HTMLButtonElement>('#preserve-ipfs')?.disabled === false);
    await successful('DELETE', {id: earlier.blobHash, source: 'article'});
    await oldLink.getByText('Copy removed', {exact: true}).waitFor();
    assert.equal((await successful('LIBRARY'))[0]?.id, later.blobHash);
    const retired = await popup.evaluate(async () => {
      const counts: number[] = [];
      for (const name of ['emberpage-writer-v1', 'emberpage-reader-v1']) {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {const request = indexedDB.open(name); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error ?? new Error('Legacy fixture read failed'));});
        counts.push(await new Promise<number>((resolve, reject) => {const request = db.transaction('records').objectStore('records').count(); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error ?? new Error('Legacy fixture read failed'));}));
        db.close();
      }
      return counts;
    });
    assert.deepEqual(retired, [0, 0]);
    await oldLink.close();
    await successful('CLEAR');
    await popup.reload();
    assert.deepEqual(publicRequests, [], 'Upgrade and exact-file selection never publish or query public services');
    console.log('PASS: packaged legacy migration keeps both exact files, private/public flags, old-link selected deletion and retires legacy article bytes without publication.');
    await mkdir('artifacts/test-drives', { recursive: true });
    if (recheck.length) {
      await popup.locator('#app').waitFor({ state: 'visible' });
    }
    for (let index = 0; index < scenarios.length; index++) {
      if (recheck.length && !recheck.includes(index + 1)) continue;
      const scenario = scenarios[index];
      assert.ok(scenario);
      const
        started = Date.now();
      actionLog.length = 0;
      lastPage = popup;
      const result: DriveResult = {
        number: index + 1,
        name: scenario.name,
        startedAt: new Date(started).toISOString(),
        actions: actionLog,
        assertions: [],
        passed: false
      };
      try {
        if (scenario.reset !== false) await reset();
        result.assertions = await Effect.runPromise(Effect.tryPromise({try: () => scenario.run(), catch: (error) => BoundaryError.from(error, error instanceof Error ? error.message : 'The browser scenario failed.')}));
        result.passed = true;
      } catch (error) {
        result.error = error instanceof Error ? error.message : 'The browser scenario failed.';
      }
      result.actions = [...actionLog];
      result.durationMs = Date.now() - started;
      const evidencePage = lastPage || popup;
      try {
        result.evidence = `artifacts/test-drives/${recheck.length ? 'recheck-' + runStamp + '-' : ''}${String(index + 1).padStart(2, '0')}.png`;
        await evidencePage.screenshot({ path: result.evidence });
      } catch {
        result.evidence = null;
      }
      results.push(result);
      await logResults();
      await browser().setOffline(false);
      console.log(
        `${result.number}/20 ${result.passed ? 'PASS' : 'FAIL'} ${scenario.name}${result.error ? ': ' + result.error : ''}`
      );
    }
    if (results.some((result) => !result.passed)) process.exitCode = 1;
  } finally {
    await writeFile(`artifacts/pinning-traffic-${runStamp}.json`, JSON.stringify(pinFixtureTraffic, null, 2));
    await context?.close();
    if (pinFixtureServer) {
      pinFixtureServer.closeAllConnections();
      await new Promise<void>((resolve, reject) => pinFixtureServer?.close(error => error ? reject(error) : resolve()));
    }
    await new Promise<void>((resolve, reject) => fixtureServer.close(error => error ? reject(error) : resolve()));
    await rm(directory, { recursive: true, force: true });
  }
}
