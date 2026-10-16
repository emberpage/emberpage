import {Effect} from 'effect';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {JSDOM} from 'jsdom';

await test('automatic RPC failure follows readable rendering, preserves focus and clears cancellation state', async t => {
  const dom = new JSDOM(await readFile(new URL('../entrypoints/reader.html', import.meta.url), 'utf8'),
    {url: `https://extension.example/reader.html?id=local&selected=${crypto.randomUUID()}`});
  const previous = {document: globalThis.document, window: globalThis.window, history: globalThis.history,
    location: globalThis.location, chrome: globalThis.chrome};
  const reply = Promise.withResolvers<unknown>();
  const actions: string[] = [];
  for (const [key, value] of Object.entries({document: dom.window.document, window: dom.window,
    history: dom.window.history, location: dom.window.location}))
    Object.defineProperty(globalThis, key, {configurable: true, value});
  Object.defineProperty(globalThis, 'chrome', {configurable: true, value: {runtime: {
    id: 'fixture', getURL: (path: string) => `chrome-extension://fixture/${path}`,
    onMessage: {addListener: () => {}},
    sendMessage(message: {action: string}) {
      actions.push(message.action);
      if (message.action === 'AUTO_CONTRIBUTE') {
        assert.match(dom.window.document.querySelector('#article')?.textContent ?? '', /Readable public copy/);
        return reply.promise;
      }
      return Promise.resolve({ok: true, data: {copyId: 'local', shared: true,
        article: {url: 'https://example.org/public', title: 'Public copy', byline: '', capturedAt: Date.now(), content: '<p>Readable public copy.</p>'},
        rating: {upvotes: 0, downvotes: 0, score: 0}}});
    }
  }}});
  t.after(() => {
    dom.window.close();
    for (const [key, value] of Object.entries(previous)) Object.defineProperty(globalThis, key, {configurable: true, value});
  });
  await Effect.runPromise(Effect.tryPromise(() => import('../src/pages/reader.ts')));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(actions, ['READ', 'AUTO_CONTRIBUTE']);
  assert.equal(dom.window.location.search.includes('selected'), false);
  const options = dom.window.document.querySelector<HTMLDetailsElement>('#article-options');
  assert.ok(options);
  options.open = true;
  const source = dom.window.document.querySelector<HTMLAnchorElement>('#source');
  assert.ok(source);
  source.focus();
  reply.reject(new Error('Synthetic automatic request rejected'));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(dom.window.document.querySelector<HTMLButtonElement>('#preserve-ipfs')?.disabled, false);
  assert.match(dom.window.document.querySelector('#ipfs-status')?.textContent ?? '', /Synthetic automatic request rejected.*local copy/);
  assert.equal(dom.window.document.activeElement, source, 'Automatic error does not steal the reader focus');
  dom.window.dispatchEvent(new dom.window.PageTransitionEvent('pagehide'));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(actions.includes('CANCEL_AUTO'), false, 'A completed failed automatic request leaves no active cancel intent');
});
