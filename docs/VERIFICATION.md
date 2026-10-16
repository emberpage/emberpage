# Testing and limitations

## Browser mesh

The packaged extension from the completed simplification cycle transferred a **433,865-byte snapshot from this Mac to a GitHub-hosted browser**, with exact size and SHA-256. Both used real offscreen documents, Chrome messaging, production CSP, IndexedDB contribution storage, WebRTC and Bitswap. No desktop node, gateway or pinning account was needed. Evidence: `artifacts/simplification-cycle/pass-27/`. This predates the delivery cycle's traffic changes; it is historical evidence, not independent-network qualification of the current source. See [delivery status](DELIVERY.md).

Current delivery pass 11 attempted the frozen packaged contributor twice. All configured bootstrap WSS handshakes closed before a response, leaving zero connections/reservations; no independent reader, ICE/Bitswap or complete-file transfer was reached. Raw socket and curl diagnostics do not identify the underlying cause. No remote Actions resources were created; both synthetic contributions/profiles were cleaned. Evidence: `artifacts/delivery/pass-11/`. Current WAN remains unqualified, with connection/discovery qualification continuing separately.

A separate standalone-browser WAN transfer passed in pass 22. Earlier public-relay attempts failed with rejected reservations, full contributor connection capacity or a handshake timeout. Mesh now leaves connection capacity for readers. These successes prove actual transfer, not guaranteed availability: contributors must remain online, browser storage is not permanent, and sustained capacity/hostile networks remain untested.

Independent-network tests used synthetic copies and direct fixture listings. A subsequent live test published one original synthetic article through the production extension, discovered it through Nostr in a fresh browser, fetched and validated it through IPFS, cached it, opened the reader UI and verified offline reading. That discovery test used two local browsers and a seeded private archive; it does not add independent-network or native capture evidence. No user article or rating was published. Disposable browser profiles and local contributions were removed; the synthetic public listing remains subject to relay retention. Evidence is retained in `artifacts/final-qualification/live-result.json`.

Optional BYOK standard IPFS pinning configuration and explicit request/status/cancel/recovery are implemented. Delivery pass 10 qualified the protocol and native background CORS against a disposable local HTTPS API fixture; no real provider account, compatibility, retention or independent retrieval is qualified. Providers must support CORS and be able to retrieve the exact CID through available routes. Provider-reported pinned is not an independently verified backup. Chrome Web Store submission and public dashboard hosting remain unconfigured. The aggregator remains metadata-only. Browser pins are neither permanent nor anonymous.

Delivery pass 12 measured and repaired concurrent upgraded-connection admission on local native peers. The current shared production owner holds 12 contributor connections with proactive admission below 8 total admitted, and 4 receiver connections; exact 1 MiB reading and failure/cancel/close recovery pass. Loopback predicate/same-IP throttle are fixture adaptations. This does not qualify relay/WebRTC reservation capacity, aggregate/per-peer stream queues, raw handshake sockets or current packaged WAN. Delivery pass 13 now rejects impossible configured frames through the existing typed native size error instead of a no-progress loop. Its bounded native worker verifies exact-fit/one-byte-over, valid partial delivery, cancellation and same-peer recovery; production fixed 256 KiB imports are unchanged. This is defensive dependency repair, not evidence of prior external exploitation or a new WAN qualification.

Delivery pass 14 used real local relay/WebRTC nodes, then stopped the relay before an exact 400,000-byte transfer over the surviving direct connection. Both STOP directions held four streams per connection, refused four excess attempts and recovered after cancellation. Sixteen stalled HOP candidates reached only 8 total reservation jobs (1 running, 7 waiting), then drained; the configured twelve-item queue boundary was not reached. This is source-bound diagnostic evidence with explicit loopback and empty-ICE adaptations, not packaged browser, NAT, WAN or complete resource qualification. Product source and the prior check/smoke/browser evidence are unchanged.

Delivery pass 15 reached the reservation boundary through real candidate churn: the native queue admitted thirteen total jobs against twelve before repair. A pinned source/distribution guard now holds twelve total (one running, eleven waiting) without lowering configuration or changing eight-connection admission. Native stop drains work; after adversarial fixture peer hints are removed, the same owner obtains a legitimate reservation. The precise admission error/coalescing branch is source-reviewed because public discovery catches its rejection. Final 257/257 checks, smoke, all twenty browser cases and migration preflight passed; Bitswap aggregate/per-peer bounds, current signed discovery and packaged WAN remain separate unverified gates.

Delivery pass 16 repaired native disconnected-ledger cancellation: five retained reads previously produced late sends and redial after disconnection. Current source stops the ledger before deleting its owner, aborts all five held reads, prevents late send/redial and completes an exact 65,536-byte healthy request on the same peers. Final 258/258 checks, smoke and twenty browser cases plus migration preflight passed. This local memory-store/loopback diagnostic does not qualify remaining per-peer/global queue pressure, Bitswap stream limits, browser WAN or a read-stage timeout; the installed sendBlocksTimeout option is unused.

Delivery pass 17 qualifies per-peer queue saturation compositionally through actual messages/native queue-full logs and held reads: twenty requests admit four triggers, then deliver twenty exact 40,000-byte files after release. Saturated cancellation and healthy recovery pass. A separate control-job churn defect reached 23 total jobs with two running; native Network disconnect/stop now cancels owned jobs and settles queued recipients. Current workload peaks 14/2/12, cancels waiting waves without disturbing healthy held sends and drains to zero; fourteen is not a configured global cap. The permanent regression proves no late target redial or post-stop frame. Final 259/259 checks, smoke and twenty browser cases plus migration preflight pass. Both Bitswap stream directions remain unverified; no new read deadline, WAN or discovery credit is inferred.

## Application checks

`pnpm check` runs unit tests, strict TypeScript, ESLint, Effect diagnostics, unused-code and architecture checks, WXT build and release validation. Chrome extension, image and aggregator smoke tests pass; all 20 sequential browser test-drive cases pass. Fixtures cover private save/read/remove, preview, text-only recovery, malformed content, offline sharing, quotas, keyboard navigation, light/dark and narrow layouts. Network evidence stays in `artifacts/browser-ipfs/`; current simplification checks and screenshots are in `artifacts/simplification-cycle/`.

Earlier native Chrome testing verified genuine toolbar capture and six embedded Wikipedia images. Automated capture fixtures use temporary local/screenshot permissions and are separate evidence.

## Reproduce

```sh
pnpm check
pnpm smoke
pnpm smoke:images
pnpm smoke:aggregator
pnpm test:drive
```

Set `CHROMIUM_EXECUTABLE` to use another installed Chromium. Tests use disposable profiles; ordinary native toolbar use needs a separate check.
