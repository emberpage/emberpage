import { BoundaryError, errorMessage } from '../domain/errors.ts';
import { Effect, Schema } from 'effect';
import { ContributionChange } from '../domain/types.ts';
import type { Rating } from '../domain/types.ts';
import { send, status, hostname, busy, element, control, sendEffect } from './ui.ts';
import { sanitizeArticle } from '../extraction/sanitize.ts';
import { normalizeUrl } from '../domain/url.ts';
const params = new URLSearchParams(location.search);
let id = params.get('id');
const selectionId = params.get('selected');
const selected = selectionId !== null;
let automaticInFlight = false;
if (selected) {
  const clean = new URL(location.href);
  clean.searchParams.delete('selected');
  history.replaceState(null, '', clean);
}
window.addEventListener('pagehide', () => {
  if (automaticInFlight && id) void send('CANCEL_AUTO', {id, selectionId}).catch(() => {});
});
function showRating(rating: Rating) {
  element('#rating-summary').textContent =
    `${rating.upvotes} helpful • ${rating.downvotes} incomplete.`;
}
const choices: [string, number][] = [
  ['#helpful', 1],
  ['#incomplete', -1]
];
for (const [selector, value] of choices) {
  const button = control(selector, 'button');
  button.addEventListener('click', () =>
    void busy(
      button,
      async () => {
        showRating(await send('RATE', { id, value }));
        status('Rating sent.');
      },
      'Sending…'
    )
  );
}
const refresh = control('#refresh-ratings', 'button');
refresh.addEventListener('click', () =>
  void busy(
    refresh,
    async () => {
      const result = await send('RATINGS', { id });
      showRating(result);
      status(result.warning || 'Ratings updated.');
    },
    'Checking…'
  )
);
const preserveButton = control('#preserve-ipfs', 'button');
const stopFile = control('#stop-file', 'button');
stopFile.addEventListener('click', () => void busy(stopFile, async () => {
  await send('STOP_FILE', {id});
  status('Contribution is off for this file. Your saved article stays. Choose the sharing action to enable it again.');
}));
let preserved = false;
let sharedCopy = false;
let contributionVersion = 0;
let removed = false;
let loaded = false;
const pendingRemovals = new Set<string>();
function markRemoved() {
  removed = true;
  preserved = true;
  preserveButton.disabled = true;
  stopFile.disabled = true;
  preserveButton.textContent = 'Copy removed';
  element('#ipfs-status').textContent = 'This saved copy was removed. The open article remains readable. Reopen it from saved articles before sharing.';
  element('#ipfs-status').classList.remove('error');
}
chrome.runtime.onMessage.addListener((input: unknown, sender: chrome.runtime.MessageSender) => {
  if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL('')) || !Schema.is(ContributionChange)(input) || removed) return;
  if (input.articleId !== undefined && input.articleId !== id) {
    if (!loaded && input.state === 'removed' && pendingRemovals.size < 200) pendingRemovals.add(input.articleId);
    return;
  }
  contributionVersion++;
  if (input.state === 'removed') {markRemoved(); return;}
  preserved = false;
  preserveButton.disabled = false;
  preserveButton.textContent = sharedCopy ? 'Keep available' : 'Share on IPFS';
  element('#ipfs-status').textContent = input.state === 'stopped'
    ? 'Contribution stopped. Your local copy is still available.'
    : 'Contribution status could not be confirmed. Your open article remains readable.';
  element('#ipfs-status').classList.toggle('error', input.state === 'unknown');
});
function ipfsError(error: unknown, focus = true) {
  element('#ipfs-status').textContent = `${errorMessage(error)} Your local copy is still available.`;
  element('#ipfs-status').classList.add('error');
  preserveButton.disabled = false;
  preserveButton.textContent = sharedCopy ? 'Keep available' : 'Share on IPFS';
  if (focus) preserveButton.focus();
}
const preserve = Effect.fn('Reader.preserve')(function* (version: number, automatic = false) {
  const keeping = sharedCopy;
  if (!automatic) element('#ipfs-status').textContent = 'Preserving and announcing this copy…';
  const result = yield* (automatic ? sendEffect('AUTO_CONTRIBUTE', {id, selectionId}) : sendEffect('CONTRIBUTE', {id}));
  if (!result) {if (!removed && version === contributionVersion) preserveButton.disabled = false; return;}
  if (result.pinned && !removed) stopFile.hidden = false;
  if (result.validationError) return yield* BoundaryError.from(undefined,result.validationError);
  if (result.cid) {
    const link = control('#ipfs-link', 'a');
    link.href = `ipfs://${result.cid}`;
    link.textContent = link.href;
    element('#ipfs-result').hidden = false;
    element('#copy-ipfs').hidden = false;
    element('#copy-label').textContent = 'IPFS copy';
  }
  if (result.shared && result.cid) {
    sharedCopy = true;
    stopFile.hidden = false;
    element('#copy-label').textContent = 'Shared copy';
    element('#ratings').hidden = false;
    element('#rating-options').hidden = false;
    element('#copy-note').hidden = false;
  }
  if (version !== contributionVersion) {
    if (!preserveButton.disabled) preserveButton.textContent = sharedCopy ? 'Keep available' : 'Share on IPFS';
    return;
  }
  if (result.shareError) {
    element('#ipfs-status').textContent = result.pinned
      ? 'Kept in this browser. Listing not published. Retry sharing to make it discoverable.'
      : `${result.shareError} Your local copy is still available.`;
    element('#ipfs-status').classList.add('error');
    preserveButton.disabled = false;
    preserveButton.textContent = result.pinned ? 'Retry sharing' : (sharedCopy ? 'Keep available' : 'Share on IPFS');
    if (!automatic) preserveButton.focus();
    return;
  }
  if (!result.shared || !result.cid) return yield* BoundaryError.from(undefined,'Sharing did not finish. Your local copy is still available.');
  preserved = true;
  sharedCopy = true;
  element('#copy-label').textContent = 'Shared copy';
  preserveButton.textContent = keeping ? 'Kept available' : 'Shared on IPFS';
  element('#ipfs-status').textContent = result.warning || 'Listed for readers. This browser keeps the copy and contributes while running. Availability depends on connected peers.';
  element('#ratings').hidden = false;
  element('#rating-options').hidden = false;
  element('#copy-note').hidden = false;
  if (!automatic) control('#copy-ipfs', 'button').focus();
});
preserveButton.addEventListener('click', () => {
  if (preserved || preserveButton.disabled) return;
  preserveButton.disabled = true;
  preserveButton.textContent = 'Preserving…';
  element('#ipfs-status').textContent = '';
  element('#ipfs-status').classList.remove('error');
  try {
    const version = contributionVersion;
    void Effect.runPromise(preserve(version)).catch(error => { if (version === contributionVersion) ipfsError(error); });
  } catch (error) { ipfsError(error); }
});
const copyIpfs = control('#copy-ipfs', 'button');
copyIpfs.addEventListener('click', () => {
  void busy(copyIpfs, async () => {
    await navigator.clipboard.writeText(control('#ipfs-link', 'a').href);
    element('#ipfs-status').textContent = 'IPFS address copied.';
  });
});
const load = Effect.fn('Reader.load')(function* () {
    const { article, rating, shared, copyId, servingOff, retained } = yield* sendEffect('READ', { id });
    id = copyId ?? id;
    loaded = true;
    if (id && pendingRemovals.has(id)) markRemoved();
    pendingRemovals.clear();
    document.title = `${article.title} · Ember Page`;
    element('#title').textContent = article.title;
    element('#meta').textContent = [
      article.byline,
      hostname(article.url),
      `Archived ${new Date(article.capturedAt).toLocaleString()}`
    ]
      .filter(Boolean)
      .join(' • ');
    const source = control('#source', 'a');
    source.href = normalizeUrl(article.url);
    source.hidden = false;
    element('#article').innerHTML = sanitizeArticle(
      article.content,
      article.url
    );
    sharedCopy = shared === true;
    stopFile.hidden = !sharedCopy && !retained;
    if (!removed && servingOff === true) element('#ipfs-status').textContent = 'Contribution is off for this file. Your saved article stays.';
    if (!removed && servingOff === null) element('#ipfs-status').textContent = 'Contribution preference could not be read. Your saved article stays readable.';
    if (!removed) preserveButton.textContent = sharedCopy ? 'Keep available' : 'Share on IPFS';
    element('#copy-label').textContent = shared
      ? 'Shared copy'
      : 'Saved copy';
    element('#ipfs-preservation').hidden = false;
    preserveButton.disabled = removed;
    element('#ratings').hidden = !shared;
    element('#rating-options').hidden = !shared;
    showRating(rating);
    element('#copy-note').hidden = !shared;
    status(params.get('notice') || '');
    if (selected && !removed && sharedCopy) {
      preserveButton.disabled = true;
      const version = contributionVersion;
      automaticInFlight = true;
      yield* preserve(version, true).pipe(
        Effect.catch(error => Effect.sync(() => {if (!removed && version === contributionVersion) ipfsError(error, false);})),
        Effect.ensuring(Effect.sync(() => {automaticInFlight = false;}))
      );
    }
});
void Effect.runPromise(load()).catch((error: unknown) => status(errorMessage(error), true));
