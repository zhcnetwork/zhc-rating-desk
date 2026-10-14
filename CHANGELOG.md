# Changelog

## 0.2.1 (2026-10-13)

Adopts ZHC Protocol core 0.2.1 (method `zhc-score/0.2.1`) and fixes the desk-level findings of the October 13
reviews (`brainstorm/2026-10-13-*`).

**Positioning.** The desk is the protocol's reference implementation and test harness, not a real company or a
real validator. The README, the story and the site snapshot say that its issuer-pays model is a conflict of
interest, what a real validator would need instead, and that its agents are governed software roles (rule-based).
The share of revenue from autonomous companies is labeled as scenario configuration.

**Authority**
- Every governed action is reserved with the core's `ExposureBook` on the role's full delegation chain, with the
  amount, tier, relative change and area its scopes need; committed once the effect is confirmed, released if not.
- Reservations persist across restarts, or are rebuilt from evidence (revenue now maps to `money.collect`).
- Usage is per scope and across a grant's `supersedes` versions, using the core's `ExposureBook` (an interim
  desk-side workaround was replaced once the core fixed both gaps). Older `reservations.json` files, with a separate
  scope map, are migrated on load.
- Approvals bind the exact request and the chain's mandate versions, and are re-checked against the current
  mandates when the human approves: a revoked mandate, a narrower version, a hard limit or a spent budget stops the
  action (Codex G01). Human decisions are `decision.made` with `outcome`.
- Mandates are signed (the accountable human; the assessor for its delegation), published in
  `manifest.signing_keys`, and verified on install and after a restart with `mandateKeyResolver`; attestations
  verify only with `validatorKeyResolver`.
- Widening rules no longer widen anything: the operator turns a refused widening into a signature request, and the
  human's signature creates a new version that `supersedes` the old one (Grok G-01). Rules are marked
  `effect: "widen"` or `"narrow"`; a satisfied widen rule does nothing, and narrowing rules still apply
  automatically. The monitor's mandate is re-issued and re-signed by the assessor whenever the assessor's version
  changes.

**Assessment**
- Measured and attested ratings require customer id = manifest id = every event's company, and score as of the
  desk's clock; a mismatch is refused and refunded per policy (Codex A03).
- Attestations carry `kid`, `manifest_sha256` and an `independence` statement, and are verified only through a
  key resolver.

**Operations**
- Directory fetches: https on port 443 to public names only, DNS checked for non-public addresses, evidence on the
  manifest's host or a subdomain, no redirects, 10-second timeout, 5 MB streaming cap (Codex H01).
- HTTP: admin bearer token for halt, approvals and revocation (generated into the data dir, mode 600, when
  `ZHC_ADMIN_TOKEN` is unset); a per-engagement token, stored as a hash, for reports and refunds.
- Payment failover only between rails of the same kind; a timeout after acceptance is settlement unknown,
  recorded, held and reconciled on the same rail with the same idempotency key.
- Kill switch semantics defined and implemented: new actions stop, queued approvals lapse and are re-requested on
  resume, in-flight calls finish and are reconciled, residual exposure is listed.
- Incidents are `incident.opened` at detection and linked from `incident.resolved`.
- The monitoring launch is evaluated by a stated retention test (`evaluated: true`, outcome from the books).
- Simulated customers' books now include refund requests, which the fail-closed integrity grade needs.
- Hardening from a review of this change: approvals are processed one at a time and claimed before they run (no
  double execution across HTTP, CLI and tick); the queue file is re-read before every write; approvals also bind
  their payload; reconciliations are saved at once, even while halted; a halted desk stays halted across a restart
  and resumes if `HALT` was removed meanwhile; malformed refund amounts are rejected; idempotency keys are scoped
  to the customer, survive a restart, and a replay shows no report; a restored mandate that no longer verifies
  disables only its role.

**Core.** Built against zhc-protocol 5297598 (exposure per scope and across versions, directional progression,
"measured" needs evidence within 7 days of `asOf`, separate mandate and validator key resolvers). The simulation's log
on its own now reads `provisional` after a week; a resumed server records fresh events at its first heartbeat. Generated customers' sales now name the service their manifest
lists, which N2 requires.

**Run (seed 42).** Final self-profile `ZH3·A [O3 D2 F3 R2] N4 S3 measured` (was `ZH3·A [O3 D2 F3 R2 N4] S3
measured`); 191 human approvals in 45 sessions, 6 rescues. ZH3 is reached on day 40 instead of day 32, because F2
now needs two price changes under mandate and the operator's pricing authority waits for the human's signature.
"Measured" is reached on day 31, as before.
