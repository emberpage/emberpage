# Development

Use Node.js 24 and the pinned pnpm version. See [setup](../README.md) and [packaging](RELEASING.md).

## Modules

| Module | Owns | Imports |
| --- | --- | --- |
| `src/domain` | Identity, schemas, route validation, ranking, contracts | Domain only |
| `src/application` | Private archives, explicit sharing, recovery | Domain; injected adapters |
| `src/storage` | Atomic IndexedDB writes, quotas, ledgers | Domain and storage |
| `src/directory` | Bounded signed Nostr listings and votes | Domain and directory |
| `src/transport` | Browser IPFS storage/transfer and verified article networking | Domain and directory; injected adapters |
| `src/extraction` | Readable HTML, images, sanitization | Domain and extraction |
| `src/platform` | Chrome capture, sealed previews, inspection, keys, mesh IPC | Domain, extraction, platform |
| `src/pages` | Popup, preview, reader | Domain, pages, HTML sanitizer |
| `src/extension.ts` | Compose extension adapters and authorize commands | Extension modules |
| `src/offscreen.ts` | Compose browser mesh and document inspection | Offscreen adapters |
| `aggregator` | Separate metadata index, SQLite, dashboard | Metadata directory and domain contracts |

Keep state, quotas, and ordering inside their owning modules. One LocalVault owns captured and received article files in emberpage-articles-v1. Its local id normally equals blobHash; contentHash groups votes and ranking, not storage or privacy decisions. Exact-file records reserved for explicit mesh contribution remain until removal, including uncertain or canceled publication. Other records retain LRU eviction. The archive reconciles existing local pin reservations before enforcing quotas; Manage also lists unmatched reservations for explicit removal without opening an unavailable article. Saving a later capture with the same content preserves a separate exact file. Sharing and receipt cancellation select that file, while the workflow lock stays on contentHash to protect legacy pending receipts. Use public Effect workflows; do not reach into storage or locks. Capture owns its tokens, screenshot limits, and seals. Directory owns event kinds, tags, versions, signing and publication validation. Network verifies snapshots and pin receipts before requesting publication. Directory queries return records and diagnostics together, so overlapping requests cannot exchange warnings or activity counts. Transport has no Chrome dependency. WXT entrypoints start the composition roots.

Use `decodeArticle(bytes, {expected: record})` to verify a file against its declared size, file hash, content hash and URL hash. Storage and transport share this check; signed listing attributes, route validation and readable-content filters remain separate checks.

Archive management uses vault summaries, without decoding article bodies. Reading and public candidates use verified full records. This lets a damaged local file remain visible for explicit removal without treating it as a readable or shareable snapshot.

The first archive operation imports both legacy vaults raw, without decoding, reencoding or applying LRU. Exact duplicate files merge their own historical flags; distinct files remain separate, and conflicting declared-hash records get opaque recovery ids. Import rows and a copied marker commit atomically, then both legacy record stores are cleared in joined transactions before a complete marker permits archive access. All three migration phases request native strict durability before source bytes retire; this browser durability hint is not an absolute hardware-loss guarantee. Interrupted retirement retries cleanup without reimporting or resurrecting deleted files. Invalid legacy metadata fails closed with original bytes kept; damaged bodies remain visible/removable after import. The combined limit is 200 files, 32 MiB logical record bytes and 32 MiB expanded JSON. Only local key bookkeeping is excluded from that archive meter; shared record/event quotas still count their ids. Old contentHash reader links resolve in Archive to a bound pending receipt first, then pending/retained/shared/latest capture order; all newly opened reader links and actions use exact local ids.

## Browser mesh

`platform/mesh` sends bounded Chrome messages to `offscreen.html`. That document has `DOM_PARSER` and `WEB_RTC` reasons: it inspects articles and hosts the Helia/libp2p node. `src/offscreen.ts` composes the browser IPFS adapter with IndexedDB persistence. No local RPC server, desktop app, or pinning account is required.

Saving privately does not start sharing. Explicit sharing retains exact archive bytes, establishes peer routes, and publishes signed metadata; retrieval verifies complete files before showing cards. **Pause contribution** stops the mesh without deleting saved copies. The next **Share on IPFS** or **Keep available** starts contribution again. Open readers receive authenticated contribution invalidations after Pause/Reset and archive removal; successful commands clear serving claims, failed commands leave status unconfirmed, and delayed sharing replies retain publication history without reviving stale serving claims. Clear invalidates all readers, while article removal targets its selected local file identity; mesh-only orphan removal uses file identity and does not broadcast article removal. Removed readers keep rendered content but require reopening from the archive before sharing, even if another stored copy exists. No status query starts the mesh. Stored pins do not establish reachability or permanent availability. External pinning services are not implemented.

## Gates

Run `pnpm status` for implemented coverage and current-source verified readiness against the fixed [delivery criteria](DELIVERY.md). Missing or stale evidence earns no verified credit.

`pnpm check` runs strict TypeScript, typed ESLint, official Effect diagnostics, unused-code/dependency scans, import rules, tests, and WXT build verification. Effect warnings/errors fail CI. JavaScript source, diagnostic suppressions, module cycles, Node imports in browser code, and aggregator imports of article transports are rejected.

The pinned Helia version has a small pnpm patch for pin-owner removal and repeated DAG references. Keep `patches/helia@7.1.16.patch`, the workspace patch registration and lockfile together. Native shared-block lifecycle tests protect retained snapshots during removal and garbage collection; remove the patch only when an upstream version passes those tests.

The transitive `@helia/utils@3.0.6` patch removes duplicate graph-walker error injection from both TypeScript source and distributed JavaScript. The queue generator remains the error owner; job rejections stay observed. Keep its patch, workspace registration and lockfile together until an upstream version passes the native missing-root, missing-descendant, synchronous-failure, cancellation and partial-iterator guards. Native per-file cleanup still requires intact DAG blocks. Explicit Reset contributions instead closes the publisher and resets only the derived mesh stores, then releases the ledger and cancels stale pending/retention metadata while preserving all vault records and identity. Recovery never reuses Remove all saved copies or silently resets unrelated contributions after a per-file failure.

CI also runs extension, image, dashboard, and test-drive smoke scripts with disposable fixtures. Evidence stays in ignored `artifacts/`; experiments stay outside active source. Read `AGENTS.md` and Effect’s complete installed guide before editing Effect code. [PROTOCOL.md](PROTOCOL.md) defines formats and limits; [VERIFICATION.md](VERIFICATION.md) distinguishes fixtures from real network evidence.

Per-file Stop contributing persists an OFF preference in the existing IPFS reservation ledger before native unpinning. Payload-free OFF rows survive reset, stay outside the 100-file/16 MiB contribution quota, and never appear as contributed files. Preference count is bounded without eviction; up to 1,000 remembered OFF rows block new contributions, while already-active files can always record OFF (at most 1,100 total rows). Failed native cleanup keeps its payload reservation quarantined, pauses the publisher, and prevents online startup until explicit cleanup, reset or selected-file re-enable. A physical stop failure remains an error and retains the publisher handle for retry. Explicit sharing re-enables only the selected exact file; READ and browsing do not. Successful cleanup releases archive retention for all records of that exact payload without deleting article bytes or publication history. Future selected-copy automatic serving consent is not implemented in this slice.
