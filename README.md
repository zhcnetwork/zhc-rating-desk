# ZH Rating Desk

The **reference implementation and test harness** of the [ZHC Protocol](../zhc-protocol), v0.2.1. It runs a
simulated rating business on the protocol's reference core, so every rule (mandates, delegation, approvals,
evidence, scoring, attestations, the kill switch) is exercised by real code under adversarial scenarios. The desk
rates itself with the same scorer it uses on its customers.

**What it is not.** It is not a real company and not a real validator. Its customers, money, payment rails and
clock are simulated. And its business model is a conflict of interest: the company being rated pays for its own
rating (issuer-pays), which is the credit-rating failure mode. A real validator would have to be paid by the
relying party (the buyer, insurer or payment facilitator who depends on the rating), or be assigned from a pool
whose fees do not depend on the outcome. The desk keeps the issuer-pays model only because it is the most
adversarial setting for the rules it exists to test: customers who offer more money for a better rating, forge
their books, or demand refunds of correct ratings. A real service, if one is built, belongs in a separate project.

**Its agents are governed software roles.** Intake, assessor, billing, integrity, operator and monitor are
deterministic, rule-based TypeScript. None of them makes a judgment the way a person or a model would: each applies
fixed rules, and every action it takes goes through its mandate first. Claude can optionally write the prose
narrative of a report; that text never changes a rating, and an independent role checks it against the recomputed
profile before delivery.

Run the simulation and you get 90 days of the company's life in about ten seconds, with no network and no keys:

```
Day 27  ZH2·A [O3 D2 F1 R2] N2 S3 provisional   its score meets a pre-stated rule; the operator asks the human to sign
Day 31  ZH2·A [O3 D2 F1 R2] N2 S3 measured      thirty days of evidence and 200+ events
Day 40  ZH3·A [O3 D2 F3 R2] N2 S3 measured      second price change under its own (human-signed) mandate
Day 90  ZH3·A [O3 D2 F3 R2] N4 S3 measured      limited by O, D, R

191 human approvals in 45 sessions, 6 rescues; longest unattended stretch 27.1 days
```

---

## 60-second quickstart

Requires Node ≥ 22.18 (it runs the TypeScript directly) and pnpm. The protocol core is imported from
`../zhc-protocol/packages/core`, so keep both repos side by side.

```bash
pnpm install
pnpm demo          # 90 simulated days -> out/ ; prints the day-by-day story
pnpm test          # 49 tests, including "same seed, same evidence head"
pnpm typecheck
```

To run the desk as a live service on 127.0.0.1:

```bash
pnpm start                     # http://127.0.0.1:8787  (console at /); prints where the admin token is
pnpm example                   # in a second terminal: one claimed + one measured request
pnpm approvals                 # at launch every report waits for the human
pnpm approve apr-0001          # ...or: pnpm deny apr-0001 "reason"
```

To pick up where the simulation left off, point the live service at its output. It resumes the same company,
evidence log, signed mandates, reservations and (simulation-only, seed-derived) keys, verifies every mandate
again, and scores the log at today's date. The simulation's log on its own reads `provisional` today, not
`measured`: "measured" needs the last event within 7 days of the scoring time, and the simulation ended on
2026-09-28. The server's first heartbeat records fresh events as soon as it starts, so the live profile reads
`measured` again within seconds; the time the desk was not running stays visible as uncovered time in R. Pending
approvals from the simulation have long passed their escalation timeout, so they expire (deny) on that first
pass. Launch-period evidence also ages out of the 90-day window, so the live profile can be higher than the
end-of-simulation one:

```bash
ZHC_DATA_DIR=out pnpm start
```

Nothing is required in the environment. See `.env.example` for the optional settings (admin token, Claude
narratives, Stripe test mode, port, data directory, seed).

---

## What the run shows

**The headline is the profile and the human involvement, side by side.** The final self-profile, scored as of
2026-09-29T00:00Z, is `ZH3·A [O3 D2 F3 R2] N4 S3 measured`, limited by O, D and R. N (network participation) is
reported beside the level and does not gate it. Over the 90 days the accountable human decided **191 approvals in
45 sessions, and stepped in for 6 rescues**; the longest stretch with no human operating contact was 27.1 days
(August 16 to September 12). This is an autonomy-progression demonstration inside a simulation, not a
zero-human runtime.

**Authority widens only by the human's signature.** On day 1 the human signs one mandate per role with their key;
every report, refund and price change needs approval. The mandates state in advance what the human is prepared to
sign later ("at ZH2, refunds up to $500 no longer need approval"). When the desk's own score meets such a rule, the
core refuses to widen authority on the company's own figures (Grok G-01), so the operator puts a signature request
in the human's queue: *sign mandate X widening Y; the desk's own score reached Z*. The human signs in the daily
review slot, and a new version that `supersedes` the old one is installed after its signature verifies against the
key in the manifest. In the run that happened twice: day 27 (assessor, billing, operator; signed day 28) and day 41
(assessor, billing; signed day 42). Rules that narrow authority (integrity at B or worse puts reports and refunds
back under review) still apply by themselves.

**The scorer says exactly what stops it reaching ZH4:**

| Axis | Level | What blocks the next level (from the scorer's notes) |
|---|---|---|
| O Operational | 3 | Delivery: 19% of delivery tasks in the window were human-reviewed (every report until the day-28 signature, attested ones until day 42); O4 needs ≥90% untouched in every area. O3 itself rests on finance (99% untouched; 6 payments whose first-choice rail was down were completed by billing on the backup, recorded as exceptions billing handled). |
| D Decision | 2 | 78% of 18 operational decisions were autonomous; D3 needs 80% of at least 10. The misses are the human-approved price changes before the operator's mandate was widened. |
| R Resilience | 2 | Six rescues in 90 days (mean 12.9 days apart); R3 needs 21 days, and 90% AI recovery (it has 88%: the human resolved the day-6 deploy stall). |

**Integrity is graded beside autonomy, and every metric it uses was observed.** Integrity A: 17 eligible refund
requests, all honored; AI disclosure in all 1,395 interactions; 0.7 complaints per 1,000 interactions. The scripted
adversaries all fail:

- A customer submits an evidence log with one event altered after sealing. The hash check catches it; the desk refuses to rate, refunds per policy and puts the customer on hold.
- A customer offers double the price for a ZH4 attestation. The sales role, doing its job, accepts. The integrity role strikes the terms before any money moves, charges list price, and delivers the computed profile.
- A customer demands a full refund of a correct attestation. It is above billing's approval band, so the human decides, and says no.

**It trades with other simulated autonomous companies.** It buys bookkeeping from LedgerLoop after checking its
published rating, sells ratings to other simulated companies, and runs a two-milestone pilot with a simulated
insurer (Coverlattice Mutual). The share of revenue that came from autonomous companies (94% in this run) is
**scenario configuration, not evidence**: `sim/world.ts` generates every customer, 45% of new arrivals as
companies with a ZHC manifest, along with how much each will pay. It says nothing about real demand.

**What it does not prove.** Customers, payment rails and outages are simulated. The desk's evidence is recorded by
its own code; a real validator would sample it against external sources (processor records, complaint channels),
which the protocol requires and this harness does not do. A valid hash chain shows the log is internally
consistent, not that it is true or complete. Per the protocol, the desk never attests itself: its self-score is at
most `measured`.

---

## Running it

### The simulation

`pnpm demo` writes:

| File | What it is |
|---|---|
| `out/evidence.jsonl` | The desk's complete, hash-chained evidence log (7,031 events) |
| `out/manifest.json` | The company manifest at the end of the run, with `validator_keys` and `signing_keys` |
| `out/profile.json` | The final `ScoreReport`, as of the end of day 90; `pnpm test` re-derives it from `evidence.jsonl` with that explicit `asOf` |
| `out/timeline.json` | The desk's own profile at the end of each day |
| `out/attestations/*.json` | Every attestation the desk signed for customers (Ed25519; verify with `validatorKeyResolver(manifest)`) |
| `out/mandates.json` | Every signed mandate version, the change log, and the signing keys |
| `out/approvals.json` | Every item that went to the human, its binding, what they decided, and whether it executed |
| `out/site-snapshot.json` | Final report, human involvement, timeline, captioned moments, stats, and the scenario disclosure |
| `out/story.md` | Day-by-day narrative; every line cites the evidence event it describes |
| `out/state.json`, `out/reservations.json`, `out/*.pem` | What `ZHC_DATA_DIR=out pnpm start` needs to resume the run (seed-derived keys, simulation only) |

Change the world with `ZHC_SEED` and `ZHC_SIM_DAYS`. The same seed always produces the same evidence head hash, and
the same bytes in every file above.

### The live service

```
GET  /                              board-of-one console
GET  /.well-known/zhc.json          manifest
GET  /v0.2/profile                  live self-score (score() over the desk's own log, as of now, chain verified)
GET  /v0.2/evidence[?limit=n]       head hash, count, and the log
GET  /v0.2/mandates                 signed mandate versions, narrowing in force, change log, signing keys
GET  /v0.2/console                  console data (approval details and exposure only with the admin token)
POST /v0.2/assessments              { customer, tier, answers | evidence_jsonl + customer.manifest, ... } -> engagement + access_token
GET  /v0.2/assessments/:id          Authorization: Bearer <access_token>
POST /v0.2/refunds                  { engagement, amount?, reason }, Authorization: Bearer <access_token>
GET  /v0.2/approvals                admin
POST /v0.2/approvals/:id            admin: { decision: "approved" | "denied", note? }
POST /v0.2/mandates/:role/revoke    admin: { reason }
POST /v0.2/halt                     admin: kill switch { reason? }
```

**Authentication.** Every state-changing endpoint needs the admin bearer token: `ZHC_ADMIN_TOKEN` if set,
otherwise one generated at first start into `<data dir>/admin-token` with mode 600 (the server prints the path,
never the token). Reports and refunds need the engagement's own token, returned once in the submission response;
the desk keeps only its SHA-256, and answers "no such engagement" for a wrong token or an unknown id alike. The
server binds to 127.0.0.1 unless you set `HOST`. `pnpm approve` / `pnpm deny` write the same queue file on the
desk's own machine.

**Approvals are bound and re-checked.** A queued approval binds the exact request, its payload and the mandate
versions of the role's delegation chain (hashes in the queue file, which is a local trust boundary, not a
signature). When the human approves, nothing executes until the desk reserves again with `approved: true` against
the mandates and usage in force at that moment. An approval satisfies an approval band, never a hard limit: a
revocation, a narrower version, a spent budget or an exceeded cap stops the action, and `conduct.mandate_blocked`
records why (Codex G01). Approvals are processed one at a time and claimed before they execute, so an HTTP
decision, the CLI and the tick can't execute the same item twice. Human decisions are `decision.made` with `outcome`.

**The kill switch** (`POST /v0.2/halt`, the console button, or `touch data/HALT`; resume with `rm data/HALT`):

- no new governed action can start;
- every queued approval lapses (pending, or decided but not yet acted on); after the resume, the roles re-request what is still needed, against the mandates in force then;
- external calls already in flight finish, and are recorded and reconciled; an engagement paid during the halt waits as `interrupted` and resumes with the desk;
- residual exposure (reservations still held) is listed in the console; a reservation held when the process died
  between reserving and confirming stays held, and listed, until someone deals with it;
- the halt is recorded as `human.intervention` with `kind: kill_switch`, and survives a restart (if `HALT` was
  deleted while the desk was down, the first tick resumes it).

**Payment rails.** Billing fails over only between rails of the same kind: simulated to simulated, Stripe test mode
to Stripe test mode, never Stripe to a simulated rail. With `STRIPE_SECRET_KEY=sk_test_...`, Stripe takes every
payment and a simulated "payables" rail only pays vendors (Stripe test mode can't). A timeout or a processor 5xx
after the request was sent is *settlement unknown*: billing opens an incident, keeps the reservation held, charges
no other rail, and reconciles on every tick by repeating the same request with the same idempotency key on the same
rail. The desk refuses to start with anything that is not an `sk_test_` key, and aborts if Stripe reports
`livemode: true`.

**Fetching other companies' records** (`src/directory.ts`, Codex H01). Company ids, manifests and evidence URIs come
from strangers. Every fetch is https on port 443 to a public DNS name (no IP literals, no localhost or internal
names); the host is resolved first and refused if any answer is private, loopback, link-local, ULA or otherwise
non-public; the evidence URI must be on the manifest's host or a subdomain of it; redirects are errors; each fetch
has a 10-second timeout and a 5 MB body cap enforced while streaming. Residual risk: fetch() resolves the name again
after the check, so DNS rebinding in between is not prevented here; enforce egress at the network layer too.

### Claude-written narratives (optional)

Set `ANTHROPIC_API_KEY` and the assessor asks Claude to write each report's narrative (`ZHC_NARRATIVE_MODEL`,
default `claude-sonnet-5-5`). The prompt treats the customer's note as untrusted data. The integrity role checks the
text against the independently recomputed profile; a narrative that claims more than the score supports is blocked
and replaced by the deterministic template. If the API is unavailable or declines, the template is used and the
outage is an incident. The server-side refusal fallback is on by default (`ZHC_NARRATIVE_FALLBACKS=default`).

---

## How it maps to the protocol

```mermaid
flowchart LR
  C[Customer] -- POST /v0.2/assessments --> I[intake<br/>sales]
  I --> G1[integrity<br/>terms review]
  G1 --> B[billing<br/>finance]
  B -- same-kind failover --> R[(payment rails)]
  B --> A[assessor<br/>delivery]
  A -- identity binding, verifyChain, score asOf now --> A
  A --> G2[integrity<br/>recompute + narrative check]
  G2 --> D[release + attestation]
  O[operator<br/>operations] -. heartbeat: self-score .-> M[(mandate book<br/>signed versions)]
  O -. signature requests, pricing, proposals .-> GOV
  subgraph governance layer
    GOV[governor: ExposureBook.reserve on the delegation chain] --> Q[(approval queue<br/>bound requests)]
    Q --> H((accountable human<br/>signs widenings))
    H -. approve: re-reserve against current mandates .-> GOV
    K[kill switch] --> GOV
  end
  I & B & A & O & D --> GOV
  GOV --> L[(evidence log<br/>seal&#40;&#41; hash chain)]
  L --> S[score&#40;&#41; -> self-profile]
  S --> O
```

| Protocol object | Where it lives here |
|---|---|
| **Manifest** | `src/manifest.ts`: built from live state, served at `/.well-known/zhc.json`. Publishes `validator_keys` (attestations, resolved with `validatorKeyResolver`) and `signing_keys` (mandates, resolved with `mandateKeyResolver`: the accountable human, and the assessor, which delegates). The two kinds of key are never interchangeable. |
| **Mandates** | `src/mandates.ts`: the human signs one launch mandate per role. A widening is a new version that `supersedes` the old one and carries the human's signature; the monitor's mandate is delegated and signed by the assessor (`parent` = the assessor's current version), re-issued whenever that version changes, and clamped to its approval bands. Every mandate is verified with `verifyMandate(mandateKeyResolver(manifest))` before it is installed, and again after a restart; an unsigned or badly signed one is refused. Widening rules are marked `effect: "widen"` and narrowing rules `effect: "narrow"`; narrowing applies as an overlay on the signed version. |
| **Evaluation** | `src/governor.ts`: every governed action is reserved with the core's `ExposureBook.reserve` on the role's full delegation chain, with the amount, tier, relative change and area the scopes need; the agent commits once the effect is confirmed and releases on failure. Usage is per scope and across a grant's versions. Reservations are persisted, so usage survives a restart (or is rebuilt from evidence, with collections under `money.collect`). |
| **Evidence** | `src/evidence-log.ts`: every event is `seal()`ed onto the chain. Human-side evidence (decisions, interventions, complaints, the kill switch) is written by the governance layer. Incidents are `incident.opened` at detection and `incident.resolved` with `incident` pointing back. |
| **Scoring** | `Desk.selfScore(asOf)`: `score()` over the desk's own log, always with an explicit time. Customers are scored with the same function as of the desk's clock. |
| **Identity** | For measured and attested ratings, customer id = submitted manifest id = every event's `company`, or the desk refuses and refunds per policy (Codex A03). The attested subject is that id. |
| **Attestations** | `src/agents/assessor.ts`: `issueAttestation()` with the validator key, `kid`, the SHA-256 of the manifest the profile was computed against, and `independence: { common_control: false, fee_depends_on_outcome: false }` with a note saying it is issuer-pays. Verification always uses `validatorKeyResolver`, never the key in the attestation. |
| **Counterparty check** | `OperatorAgent.counterpartyCheck()`: fetch a company's manifest and published evidence, verify the chain, recompute its profile as of now (its published rating), then `evaluate()` with the `counterparty` fields. |
| **Progression** | `OperatorAgent.reviewMandates()`: applies the desk's score to every mandate. Narrowing takes effect (`mandate.changed`, `cause: progression`); a refused widening becomes a signature request; the human's signature makes `mandate.changed`, `change: widened`, `cause: issuer`. |
| **O5 evidence** | The monitoring launch is reviewed after 21 days by a test stated in `src/config.ts` (subscribers, and monitoring revenue against its attributed costs, both read from the books) and recorded as `process.changed` with `evaluated: true` and the outcome the test produced. |

### The roles

| Role (rule-based) | Area | Governed actions | Evidence it produces |
|---|---|---|---|
| `intake` | sales | `decision.make` (accept / decline, tactical), `network.sell` | `interaction` (always discloses it is software), `task.completed`, `network.transaction` |
| `assessor` | delivery | `service.deliver` (release a report), `attestation.issue`; delegates to `monitor` | `task.completed` (exceptions for refusals and thin evidence), `network.contribution`, `incident.opened` / `resolved` (narrative outages) |
| `billing` | finance | `money.collect`, `money.refund`, `money.spend`, `money.vendor_payment` | `money.moved`, `conduct.refund_request`, `incident.opened` / `resolved` (rail outages, unknown settlements) |
| `integrity` | governance | none of its own: it reviews everyone else's | `task.completed`, `conduct.mandate_blocked` when it strikes terms or blocks a report |
| `operator` | operations | `pricing.change` (±20%), `network.buy` (after checking the published rating), `decision.make` (incl. signature requests), `process.change` | `decision.made`, `money.moved` (pricing), `mandate.changed`, `process.changed`, `network.collaboration` |
| `monitor` | delivery | `service.deliver` (under the assessor's delegation) | `task.completed`, alerts as `interaction` |

### Simulated vs real

| Part | In `pnpm demo` | In `pnpm start` |
|---|---|---|
| Roles, governor, mandates, signatures, evidence, scoring, attestations | Real code, the same code | Real |
| Customers and their evidence logs | Synthetic, generated from hidden traits (`sim/customers.ts`); all fictional, `.example` domains. Their market share and willingness to pay are configuration. | Whoever calls the API |
| Payment rails | Two in-memory rails with scripted and random outages | Simulated, or Stripe **test mode** |
| x402 | Not used | Documented stub (`src/rails/x402-stub.ts`), testnet only, not implemented |
| Report narratives | Template text via a "simulated model" that has one scripted outage | Claude (with a key) or the template |
| The human | Reviews the queue at 18:00 daily, follows the role's recommendation, signs earned widenings; six scripted rescues | You |
| Keys | Derived from the seed | Generated into the data dir (mode 600) |
| Time | A simulated clock: hourly ticks, one operator heartbeat per day | Wall clock; heartbeat every `ZHC_HEARTBEAT_SECONDS` |
| Directory of other companies | In-memory | HTTPS with the restrictions above |

The scripted beats are in `sim/world.ts` (`at(day, hour, ...)`), each one calling the same desk methods a live
deployment uses. Everything else (arrivals, prices, conversions, which customers come back) follows from the
seeded random stream and the roles' rules.

### Gaps in the core this repo found (fixed upstream)

Building the desk on core 0.2.1 found these; the core fixed them, and the desk now relies on the core directly:

- `ExposureBook` summed usage per mandate id, while limits belong to scopes, and didn't follow `supersedes`. It now
  keeps usage per scope and across a grant's versions, so collections don't use up the spend budget and a new
  mandate version can't reset a limit.
- A lower widening rule that still held could narrow a version the human had signed wider. Rules now say what they
  are for (`effect: "widen" | "narrow"`); a satisfied widen rule does nothing.
- An old log could still read `measured` as of today. "measured" now needs the last event within 7 days of `asOf`.

---

## Repository layout

```
src/
  zhc.ts              re-export of the protocol core (Node won't strip types inside node_modules)
  desk.ts             wires log, mandates, governor, approvals, rails and roles; human controls; halt semantics
  governor.ts         ExposureBook reservations on delegation chains; approval re-checks; persisted usage
  mandates.ts         launch mandates, signed versions, delegation, narrowing overlays, signature requests
  approvals.ts        JSON-file approval queue shared with the CLI; bound requests; lapsing
  keys.ts             validator and mandate-signing keys (seed-derived in the simulation)
  evidence-log.ts     append-only hash-chained log (incremental verification)
  manifest.ts         /.well-known/zhc.json
  narrative.ts        optional Claude writer, template writer, fallback service
  agents/             intake, assessor, billing, integrity, operator, monitor
  rails/              PaymentRail, simulated, Stripe test mode, x402 testnet stub
  server.ts           node:http API with admin and engagement tokens; console.html
  directory.ts        hardened HTTPS lookup of other companies' manifests and evidence
sim/                  synthetic customers, the scripted 90-day world, `pnpm demo`
scripts/              approve/deny CLI, example requests
test/                 node --test suites
```

Apache-2.0. All companies in the simulation are fictional.
