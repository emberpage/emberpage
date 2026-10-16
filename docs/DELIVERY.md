# Delivery status

Run `pnpm status` for **implemented coverage** and **verified readiness** against the current agreed target. `pnpm status --json` includes the source fingerprint, rubric hash and each gate. These percentages measure the fixed acceptance inventory in [DELIVERY.json](DELIVERY.json), not elapsed time, lines changed, test counts or old audit passes. They are not estimates of time remaining or guarantees of security.

The baseline at `d2af85afe82bf91d1c766c8988124af0e61a9ede` implements 60/100 points. Fresh-cycle verified readiness starts at 0/100. The previously released build has substantial unit, browser and real network evidence in [VERIFICATION.md](VERIFICATION.md); that evidence is historical support and does not automatically qualify changed code.

## Ownership and cadence

The supervisor owns scope, assignment, serial verification and integration. The auditor independently accepts or rejects evidence, reviews security/quality and maintains the fixed inventory. The implementer owns application changes and supplies reproducible checks. Implementation self-report does not earn verified points. Every ten-minute heartbeat reconciles the active task/process first, then advances one bounded slice. Test commands and implementation passes never overlap. Interrupted work resumes without counting twice.

Historical pass 01 acceptance raised source-implemented coverage to **65/100** and verified readiness for that source to **40/100**. Accepted evidence: `artifacts/delivery/pass-01/check.log` (176/176 tests and full gates), `smoke.log` and `test-drive.log` (20/20 browser cases). Native pin maintenance remains local-only and preserves the live publisher; the durable quota survives reconstruction, serializes concurrent debits, retains canceled charges and rejects malformed storage. Actual wire upload speed and D5 recovery remain open. Browser evidence uses disposable fixtures, a fixture host permission in place of toolbar activeTab, blocked public DNS and production CSP; it establishes neither a fresh WAN transfer nor human usability. Run `pnpm status` for the current fingerprint-bound result.

Pass 02 delivered the native duplicate-error fix: the unchanged original absent-root diagnostic and minimized native absent-root/descendant diagnostics now exit 0 with no detached asynchronous rejection. The registered `@helia/utils@3.0.6` source/distribution patch leaves the queue generator as the sole error owner; native guards cover exact error identity, blocked-read cancellation, early return and restored exact-block cleanup. `artifacts/delivery/pass-02/DIAGNOSIS.md` retains red/green commands and scope. Full checks passed **180/180** tests, extension smoke and **20/20** browser cases; all command processes exited 0. Fresh verification is **40/100** for this source; recovery stays unverified and no clean-review credit is awarded.

Pass 02 independently identified a previously over-credited criterion: failed deletion must leave **no stranded blocks**, while a permanently incomplete local DAG can currently prevent both per-copy removal and Clear. The application retains the article and reservation safely, but its supported cleanup recovery is unfinished. The auditor therefore changed `recovery.implemented` to false, reducing implemented coverage from 65 to **60/100** without changing weights or acceptance. This correction is separate from the delivered native rejection fix; passing diagnostics cannot substitute for the remaining workflow. Historical pass-01 acceptance remains recorded.

Pass 03 delivered and independently accepted explicit **Options → Reset contributions** recovery. It stops the mesh, joins native writes, destroys only derived mesh stores, releases reservations after deletion and reconciles both vaults/receipts without changing saved bytes, publication history, Nostr identity or the durable traffic budget. Final commands exited 0: **192/192** checks, extension smoke and **20/20** browser cases, including the reset case with a deliberately blocked native IndexedDB deletion. The initial browser fixture failed before reset because of serialized helper code; its failure is preserved and the corrected focused case and complete suite both passed. Light/dark packaged screenshots confirm the scope and confirmation fit. D5b restores recovery coverage (+5); newly found D6 makes usable-flows incomplete (−5), so current coverage remains **60/100 implemented, 40/100 verified**. This unchanged score records real delivered recovery and a newly exposed gap separately. No clean-review credit or fresh WAN claim is awarded.

Reset is global and explicit; a failed per-file removal never silently resets other contributions. Failed close preserves its handle and prevents deletion. A failed consent write still attempts physical session closure and warns that contribution may resume after restart; durable pause cannot be promised while storage rejects writes. Another open IndexedDB handle can keep deletion pending; maintenance remains held until native completion. These limits are exposed rather than bypassed with timeout races or fallback stores.

Pass 04 resolved D6 and adjacent D7 in the existing authenticated IPC seam. Already-open readers now invalidate serving claims after Pause/Reset, distinguish global Clear and selected-record removal, preserve readable DOM/history and reject unrelated/malformed events. A version guard prevents delayed CONTRIBUTE replies from restoring obsolete serving state; stopping never publishes or reseeds. Reopened readers remain neutral without a status query or node startup. Failed workflow events say status is unconfirmed and preserve the original command error. The packaged regression uses a clearly labeled synthetic successful share reply (no PIN/Nostr publication), followed by real background/offscreen Pause, Reset, DELETE and Clear; a second reader proves selected removal is scoped. Old-source unit/browser red evidence is retained. Final **193/193** checks, extension smoke and **20/20** browser cases all exited 0. Usable-flows is restored after independent source and screenshot review: **65/100 implemented, 45/100 verified** for the current fingerprint. No fresh WAN or comprehensive clean-review credit is awarded.

The inventory is the single acceptance list. Changing scope or weights requires an explicit recorded rationale; weights always total 100. Existing functionality is preserved even when a new gate is incomplete. Each gate is all-or-nothing: no invented partial credit. Every code change invalidates current verification conservatively; documentation changes do not. Updating an implemented flag does not invalidate the otherwise unchanged rubric.

## Ordered work

1. Unify article persistence and safely upgrade both old vaults. Keep publication, local retention and serving policy distinct fields, independent of who first captured the article. Preserve exact original files, contribution reservations and recoverable pending shares, including duplicate and interrupted upgrades.
2. Add global contribution consent and persistent per-file overrides. Save stays private. After consent, default reseeding applies to a **selected public copy explicitly opened/downloaded**, not every candidate fetched to validate search cards. Find saved copies must not silently publish twenty candidate mirrors. Off survives restart and rediscovery; seeding failures cannot destroy offline reading or inflate votes.
3. Protect contributors: durable traffic accounting first; then qualify an actual aggregate outbound rate bound. Blockstore read pacing is conservative protection, not proof of a wire upload-speed cap.
4. Add optional BYOK standard IPFS pinning with protected local credentials and explicit requests. Keep queue/pinning/failed separate from confirmed pinned. Test provider retrieval capability honestly; a submitted CID is not a retention guarantee. No account purchase or mandatory external service.
5. Requalify the packaged extension, then complete two comprehensive clean reviews and produce the testing ZIP.

## Findings and release blockers

| ID | Severity | Finding and code evidence | Acceptance gates |
| --- | --- | --- | --- |
| D1 | High product blocker | Writer/reader stores and role-dependent workflow remain separate: `src/extension.ts:76-77`, `src/application/archive.ts:430-450`. A migration must preserve privacy and retained bytes. | unified-articles, archive-upgrade |
| D2 | High product blocker | Received public copies are saved without consent-based serving or a per-file stop control: `src/application/archive.ts:334-338`, `src/pages/reader.ts:127`. | default-reseeding, per-file-serving |
| D3 | Medium resource protection | Durable accounting and conservative block-read pacing are now implemented and tested. Actual wire upload rate remains unqualified; the original counter reset on recreation: `src/transport/ipfs.ts:86-95` at baseline. | upload-rate, durable-traffic |
| D4 | Product blocker | Optional external pinning configuration/lifecycle is absent; [DEVELOPMENT.md](DEVELOPMENT.md) explicitly records this. | pinning-configuration, pinning-lifecycle |
| D5b | Resolved in pass 03 | Explicit Reset contributions removes damaged derived DAG stores through public lifecycle APIs while preserving archives, identity and traffic accounting. Native failure/cancellation and actual packaged reset cases passed; per-file cleanup errors point to this explicit recovery. | recovery |
| D6 | Resolved in pass 04 | Authenticated live reader notifications invalidate Pause/Reset success claims and late share replies; failed operations remain explicitly unconfirmed. Native packaged delivery and negative sender tests passed. | usable-flows |
| D7 | Resolved in pass 04 | Global Clear marks open copies removed; selected DELETE changes only matching article readers. Removed pages keep readable DOM but disable sharing until reopened, without claiming all duplicate/public copies vanished. | usable-flows |

D6 temporarily removed usability coverage in pass 03; pass 04 restores it only after current-source negative sender, ordering and native browser evidence. Historical passes remain recorded rather than silently carried forward.

These are targeted source findings, not a full independent security audit. Existing controls include authenticated extension messages, allowlist sanitization, file/image/decompression quotas, signed metadata checks, public route validation and restrictive packaged CSP. Reverify those controls after changed workflows. Public peer discovery, hostile networks, long-lived relay-route renewal and browser lifetime still need explicit observations; a stored CID or pin alone proves none of those. Search listings currently have bounded retention; no permanence or anonymity claim is accepted.

## Evidence and reproducible metrics

Observed results live in ignored `artifacts/delivery/scorecard.json`, keeping private logs/screenshots outside Git. An absent file means zero fresh verified points. Its shape is:

```json
{
  "version": 1,
  "observations": [{
    "id": "private-save",
    "result": "pass",
    "fingerprint": "64 lowercase hex characters from pnpm status --json",
    "rubricHash": "64 lowercase hex characters from the same report",
    "verifiedAt": "2026-10-15T00:00:00Z",
    "evidence": ["artifacts/delivery/pass-01/check.log"]
  }]
}
```

Keep one latest observation per gate. Evidence paths must exist locally. A pass counts only for an implemented gate and matching source/rubric fingerprints. Fingerprinting includes tracked and untracked product, tests, scripts, build configuration and CI files; it excludes docs and ignored artifacts. This deliberately rejects stale passes after any covered source change, rather than guessing which tests might still apply. Validation rejects unknown/duplicate gates and a drifting denominator. The command makes no network calls and does not execute tests or manufacture evidence.

Reuse the existing gates before adding infrastructure: `pnpm check`, extension smoke, image smoke, aggregator smoke and sequential `pnpm test:drive`, with command exit status, durations, source fingerprint and evidence paths retained per pass. Require the overall process to exit successfully and inspect post-test diagnostics: individual passing test counts do not qualify a command that later reports asynchronous activity or unhandled rejection. `pnpm check` alone cannot award browser/WAN gates. Record named scenario results for private save, consent denied/granted, selected-copy reseed, per-file/global off, restart, quota exhaustion, offline/error recovery and exact CID preservation. Rate qualification needs simultaneous readers plus measured outbound bytes/time; durable quota qualification needs restart/concurrency/corrupt-state tests. Log counts, stage, elapsed time and typed failures; redact tokens, private keys, article bodies and browsing URLs. No remote telemetry service is required.

Independent-network qualification must use the packaged offscreen extension, synthetic files, complete hash/size checks and clean disposal. Keep public Nostr discovery separate from a supplied fixture listing, and relay reservation/dial/ICE/Bitswap stages separate from final transfer success. Observe route refresh after restart/idle time; record retention limits and unresolved cases rather than claiming universal reachability.

Testing release readiness requires every gate implemented and independently verified on the final source, no unresolved actionable high/critical security or data-loss finding, two consecutive comprehensive clean reviews, and a verified ZIP/checksum. An optional provider's real account test may require user-supplied credentials; report that qualification gap explicitly, without creating accounts or pretending a fixture is a live provider. No Web Store publication, production dashboard hosting, central cache or public release is required by this delivery cycle.
