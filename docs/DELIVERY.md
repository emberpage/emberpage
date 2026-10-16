# Delivery status

Run `pnpm status` for **implemented coverage** and **verified readiness** against the current agreed target. `pnpm status --json` includes the source fingerprint, rubric hash and each gate. These percentages measure the fixed acceptance inventory in [DELIVERY.json](DELIVERY.json), not elapsed time, lines changed, test counts or old audit passes. They are not estimates of time remaining or guarantees of security.

The baseline at `d2af85afe82bf91d1c766c8988124af0e61a9ede` implements 60/100 points. Fresh-cycle verified readiness starts at 0/100. The previously released build has substantial unit, browser and real network evidence in [VERIFICATION.md](VERIFICATION.md); that evidence is historical support and does not automatically qualify changed code.

## Ownership and cadence

The supervisor owns scope, assignment, serial verification and integration. The auditor independently accepts or rejects evidence, reviews security/quality and maintains the fixed inventory. The implementer owns application changes and supplies reproducible checks. Implementation self-report does not earn verified points. Every ten-minute heartbeat reconciles the active task/process first, then advances one bounded slice. Test commands and implementation passes never overlap. Interrupted work resumes without counting twice.

The first resource slice raised source-implemented coverage to **65/100** and current-source verified readiness to **40/100**. Accepted evidence: `artifacts/delivery/pass-01/check.log` (176/176 tests and full gates), `smoke.log` and `test-drive.log` (20/20 browser cases). Native pin maintenance remains local-only and preserves the live publisher; the durable quota survives reconstruction, serializes concurrent debits, retains canceled charges and rejects malformed storage. Actual wire upload speed and D5 recovery remain open. Browser evidence uses disposable fixtures, a fixture host permission in place of toolbar activeTab, blocked public DNS and production CSP; it establishes neither a fresh WAN transfer nor human usability. Run `pnpm status` for the current fingerprint-bound result.

The inventory is the single acceptance list. Changing scope or weights requires an explicit recorded rationale; weights always total 100. Existing functionality is preserved even when a new gate is incomplete. Each gate is all-or-nothing: no invented partial credit. Every code change invalidates current verification conservatively; documentation changes do not. Updating an implemented flag does not invalidate the otherwise unchanged rubric.

## Ordered work

1. Protect contributors: durable traffic accounting first; then qualify an actual aggregate outbound rate bound. Blockstore read pacing is conservative protection, not proof of a wire upload-speed cap.
2. Diagnose D5: reproduce the native missing-DAG pin-walk rejection and repair recovery without suppressing errors or disturbing live routes. No comprehensive clean-review credit is awarded while this remains open.
3. Unify article persistence and safely upgrade both old vaults. Keep publication, local retention and serving policy distinct fields, independent of who first captured the article. Preserve exact original files, contribution reservations and recoverable pending shares, including duplicate and interrupted upgrades.
4. Add global contribution consent and persistent per-file overrides. Save stays private. After consent, default reseeding applies to a **selected public copy explicitly opened/downloaded**, not every candidate fetched to validate search cards. Find saved copies must not silently publish twenty candidate mirrors. Off survives restart and rediscovery; seeding failures cannot destroy offline reading or inflate votes.
5. Add optional BYOK standard IPFS pinning with protected local credentials and explicit requests. Keep queue/pinning/failed separate from confirmed pinned. Test provider retrieval capability honestly; a submitted CID is not a retention guarantee. No account purchase or mandatory external service.
6. Requalify the packaged extension, then complete two comprehensive clean reviews and produce the testing ZIP.

## Findings and release blockers

| ID | Severity | Finding and code evidence | Acceptance gates |
| --- | --- | --- | --- |
| D1 | High product blocker | Writer/reader stores and role-dependent workflow remain separate: `src/extension.ts:76-77`, `src/application/archive.ts:430-450`. A migration must preserve privacy and retained bytes. | unified-articles, archive-upgrade |
| D2 | High product blocker | Received public copies are saved without consent-based serving or a per-file stop control: `src/application/archive.ts:334-338`, `src/pages/reader.ts:127`. | default-reseeding, per-file-serving |
| D3 | Medium resource protection | Durable accounting and conservative block-read pacing are now implemented and tested. Actual wire upload rate remains unqualified; the original counter reset on recreation: `src/transport/ipfs.ts:86-95` at baseline. | upload-rate, durable-traffic |
| D4 | Product blocker | Optional external pinning configuration/lifecycle is absent; [DEVELOPMENT.md](DEVELOPMENT.md) explicitly records this. | pinning-configuration, pinning-lifecycle |
| D5 | Medium recovery qualification gap | A native missing-DAG pin-walk experiment produced an unhandled rejection even when the caller expected rejection. The local-only maintenance composition prevents network fetch/announcement but does not qualify this error path. Reproduce with `pnpm exec tsx artifacts/delivery/pass-01/missing-dag.ts`; the observed exit 1 and stack are retained in `missing-dag-result.json` and `missing-dag.log` alongside it. Diagnose the observed stage before claiming clean recovery. `src/transport/ipfs.ts` (`SnapshotPins`) and installed `@helia/utils/src/graph-walker.ts:103-111` are relevant paths, not an established production root cause. | recovery |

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

Reuse the existing gates before adding infrastructure: `pnpm check`, extension smoke, image smoke, aggregator smoke and sequential `pnpm test:drive`, with command exit status, durations, source fingerprint and evidence paths retained per pass. `pnpm check` alone cannot award browser/WAN gates. Record named scenario results for private save, consent denied/granted, selected-copy reseed, per-file/global off, restart, quota exhaustion, offline/error recovery and exact CID preservation. Rate qualification needs simultaneous readers plus measured outbound bytes/time; durable quota qualification needs restart/concurrency/corrupt-state tests. Log counts, stage, elapsed time and typed failures; redact tokens, private keys, article bodies and browsing URLs. No remote telemetry service is required.

Independent-network qualification must use the packaged offscreen extension, synthetic files, complete hash/size checks and clean disposal. Keep public Nostr discovery separate from a supplied fixture listing, and relay reservation/dial/ICE/Bitswap stages separate from final transfer success. Observe route refresh after restart/idle time; record retention limits and unresolved cases rather than claiming universal reachability.

Testing release readiness requires every gate implemented and independently verified on the final source, no unresolved actionable high/critical security or data-loss finding, two consecutive comprehensive clean reviews, and a verified ZIP/checksum. An optional provider's real account test may require user-supplied credentials; report that qualification gap explicitly, without creating accounts or pretending a fixture is a live provider. No Web Store publication, production dashboard hosting, central cache or public release is required by this delivery cycle.
