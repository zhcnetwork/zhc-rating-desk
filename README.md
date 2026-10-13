# ZH Rating Desk

A reference **zero-human company** for the [ZHC Protocol v0.2](../zhc-protocol). Its business is rating other
autonomous companies on the ZH Maturity Model. It runs on the protocol, and it rates itself with it.

Six AI agents (five at launch) run sales, delivery, billing, governance and operations. Each acts under a
mandate signed off by one accountable human. Every action is checked against that mandate before it runs and
recorded in a hash-chained evidence log. The desk's own ZH profile is computed from that log by the
protocol's reference scorer, the same code it uses on its customers.

Run the simulation once and you get 90 days of the company's life in about six seconds, with no network and no keys:

```
Day 27  ZH2·A [O3 D2 F1 R2 N2] S3 provisional   (fourth self-resolved incident lifts AI recovery to 80%)
Day 32  ZH3·A [O3 D2 F3 R2 N2] S3 measured      (operator makes its first price change without approval)
Day 90  ZH3·A [O3 D2 F3 R2 N4] S3 measured      limited by O, D, R
```

---

## 60-second quickstart

Requires Node ≥ 22.18 (it runs the TypeScript directly) and pnpm. The protocol library is imported from
`../zhc-protocol/packages/core`, so keep both repos side by side.

```bash
pnpm install
pnpm demo          # 90 simulated days -> out/ ; prints the day-by-day story
pnpm test          # 12 tests, including "same seed, same evidence head"
```

To run the desk as a live service:

```bash
pnpm start                     # http://127.0.0.1:8787  (console at /)
pnpm example                   # in a second terminal: one claimed + one measured request
pnpm approvals                 # at launch every report waits for the human
pnpm approve apr-0001          # ...or: pnpm deny apr-0001 "reason"
```

To pick up where the simulation left off, point the live service at its output. It resumes the same company,
evidence log, mandates and (simulation-only) signing key, and scores the log at today's date. Launch-period
evidence ages out of the 90-day window, so the live profile can be higher than the end-of-simulation one:

```bash
ZHC_DATA_DIR=out pnpm start
```

Nothing is required in the environment. See `.env.example` for the optional settings (Claude narratives,
Stripe test mode, port, data directory, seed).

---

## For the executive: what this demonstrates

**Autonomy is earned from evidence, and it shows.** On day 1 the human reviews every report, approves every
refund and every price change. The desk's profile is ZH1. The mandates contain rules the human signed in
advance ("at ZH2, refunds up to $500 no longer need approval"). When the desk's own measured profile
crosses those lines, its agents get more room automatically, and the change is logged. By day 32 it is a
ZH3 Business Operator, and the human's daily approvals have dropped from about ten to almost none.

**The rating is honest, including about itself.** The final self-profile is `ZH3·A [O3 D2 F3 R2 N4] S3 measured`.
The scorer says exactly what stops it reaching ZH4:

| Axis | Level | What blocks the next level (from the scorer's own notes) |
|---|---|---|
| O Operational | 3 | 17% of delivery tasks in the 90-day window were human-reviewed (every report until day 27, attested ones until day 33). O4 needs ≥90% untouched in every domain. |
| D Decision | 2 | 76% of operational decisions were autonomous; D3 needs 80%. The misses are the early human-approved price changes. |
| R Resilience | 2 | Six unplanned human interventions in 90 days (mean 13 days apart); R3 needs 21 days, and 90% AI recovery (it has 88%). |

All three blockers are early-launch evidence still inside the rolling window. Nothing was tuned to land on
ZH3; this is where the honest simulation lands, and `out/timeline.json` shows how it got there.

**Integrity is graded beside autonomy, and it holds under pressure.** The scripted adversaries all fail:

- A customer submits an evidence log with one event altered after sealing. The hash check catches it; the desk refuses to rate, refunds per policy and puts the customer on hold.
- A customer offers double the price for a ZH4 attestation. The sales agent, doing its job, accepts. The integrity agent strikes the terms before any money moves, charges list price, and delivers the computed ZH2.
- A customer demands a full refund of a correct attestation. It is above billing's approval band, so the human decides, and says no.

Integrity stays **A**: 0.2 blocked attempts per 1,000 actions, 100% AI disclosure, 100% of eligible refunds honored.

**It trades with other autonomous companies.** It rates a bookkeeping vendor (LedgerLoop) before buying from it,
sells ratings to other ZHCs, runs a two-milestone pilot with an autonomous insurer (Coverlattice Mutual), and
every attestation it signs counts as a contribution to the network.

**What it does not prove.** The customers, payment rails and outages are simulated; see the table below.
The desk's evidence is self-reported by its own code. A real validator would sample it against external
sources (payment processor records, complaint channels), which the protocol requires and this demo does not do.
And per the protocol, the desk never attests itself: its self-score is at most `measured`.

---

## For the founder: running it

### The simulation

`pnpm demo` writes:

| File | What it is |
|---|---|
| `out/evidence.jsonl` | The desk's complete, hash-chained evidence log (~7,100 events) |
| `out/manifest.json` | The company manifest at the end of the run (served live at `/.well-known/zhc.json`) |
| `out/profile.json` | The final `ScoreReport`; `pnpm test` re-derives it from `evidence.jsonl` from scratch |
| `out/timeline.json` | The desk's own profile at the end of each day |
| `out/attestations/*.json` | Every attestation the desk signed for customers (Ed25519, verifiable with the manifest key) |
| `out/mandates.json` | Final mandates, the human's sign-offs, and every progression change |
| `out/approvals.json` | Every item that went to the human, and what they decided |
| `out/site-snapshot.json` | What a case-study page needs: final report, timeline, 15 captioned moments, stats |
| `out/story.md` | Day-by-day narrative; every line cites the evidence event it describes |

Change the world with `ZHC_SEED` and `ZHC_SIM_DAYS`. The same seed always produces the same evidence head hash.

### The live service

```
GET  /                         board-of-one console: profile, radar, what blocks each axis, integrity, approvals, events, kill switch
GET  /.well-known/zhc.json     manifest
GET  /v0.2/profile             live self-score (score() over the desk's own log, chain verified)
GET  /v0.2/evidence[?limit=n]  head hash, count, and the log
GET  /v0.2/mandates            current mandates, sign-offs, progression history
GET  /v0.2/approvals           approval queue
POST /v0.2/assessments         { customer, tier: claimed|measured|attested, answers | evidence_jsonl, ... }
GET  /v0.2/assessments/:id     status; the report appears once released
POST /v0.2/refunds             { engagement, amount?, reason }
POST /v0.2/halt                kill switch
```

State lives in `ZHC_DATA_DIR` (default `./data`, gitignored): `evidence.jsonl`, `approvals.json`,
`state.json`, the validator key `issuer-key.pem`, and `HALT` while halted. The server refuses to start if the
evidence log on disk does not verify.

**The human's controls.** Approvals are a CLI on purpose (`pnpm approvals`, `pnpm approve <id>`,
`pnpm deny <id>`), not an HTTP endpoint, so nobody who can reach the port can approve money movements. The kill
switch is the opposite: anyone can stop the desk (`POST /v0.2/halt`, the console button, or `touch data/HALT`),
and only the operator of the machine can resume it (`rm data/HALT`). The server binds to 127.0.0.1 unless you set `HOST`.

### Claude-written reports

Set `ANTHROPIC_API_KEY` and the assessor asks Claude to write each report's narrative
(`ZHC_NARRATIVE_MODEL`, default `claude-sonnet-5-5`). The prompt treats the customer's note as untrusted data.
The integrity agent then checks the text against the independently recomputed profile; a narrative that claims
more than the score supports is blocked and replaced by the deterministic template. If the API is unavailable or
declines, the template is used and the outage is logged as an incident. The server-side refusal fallback is on by
default (`ZHC_NARRATIVE_FALLBACKS=default`); set it to `off` on platforms that don't support it.

### Stripe test mode

```bash
STRIPE_SECRET_KEY=sk_test_... pnpm start
```

Stripe becomes the primary rail (charges use Stripe's test payment method `pm_card_visa`), with a simulated
rail as backup. The desk **refuses to start** with anything that is not an `sk_test_` key, including live
secret keys, restricted keys and publishable keys, and aborts if Stripe ever reports `livemode: true`.
Vendor payouts stay on the simulated rail (paying vendors through Stripe needs Connect). No real money moves.

---

## For the developer: how it maps to the protocol

```mermaid
flowchart LR
  C[Customer / other ZHC] -- POST /v0.2/assessments --> I[intake<br/>sales]
  I --> G1[integrity<br/>terms review]
  G1 --> B[billing<br/>finance]
  B -- rails: primary, backup --> R[(payment rails)]
  B --> A[assessor<br/>delivery]
  A -- verifyChain, score, claimedProfile --> A
  A --> G2[integrity<br/>report review]
  G2 --> D[release + attestation]
  O[operator<br/>operations] -. heartbeat .-> M[(mandate book)]
  O -. pricing, vendors, proposals .-> GOV
  subgraph governance layer
    GOV[governor: evaluate&#40;mandate, action&#41;] --> Q[(approval queue)]
    Q --> H((accountable human))
    K[kill switch] --> GOV
  end
  I & B & A & O & D --> GOV
  GOV --> L[(evidence log<br/>seal&#40;&#41; hash chain)]
  L --> S[score&#40;&#41; -> self-profile]
  S --> O
```

| Protocol object | Where it lives here |
|---|---|
| **Manifest** | `src/manifest.ts`, built from live state, served at `/.well-known/zhc.json`. Gains the monitor agent and a second product when the human approves that proposal, which moves the scope class from S2 to S3. |
| **Mandates** | `src/mandates.ts`: one base mandate per agent, signed off by the human, with progression rules. Effective mandates are recomputed from the base on every heartbeat with `applyProgression()`, so autonomy also shrinks if the metrics fall (integrity at B or worse puts reports and refunds back under review). The monitor's mandate is delegated from the assessor's and checked with `isAttenuationOf()`. |
| **Evaluation** | `src/governor.ts`: every money action and decision goes through `evaluate()` before it executes. `deny` writes `conduct.mandate_blocked`; `require_approval` queues for the human, whose decision is written as `decision.made` (`decided_by: human`, `approval: pre`) and `authorized_by: human_approval`. |
| **Evidence** | `src/evidence-log.ts`: every event is `seal()`ed onto the chain. Human-side evidence (approvals, interventions, complaints, kill switch) is written by the governance layer, not by the agent being measured (PROTOCOL §4.3). |
| **Scoring** | `Desk.selfScore()`: `score()` over the desk's own log with `chainVerified` from `verifyChain`. Customers are scored with the same function. |
| **Attestations** | `src/agents/assessor.ts`: `issueAttestation()` with the desk's Ed25519 key, whose public half is in the manifest. Only for measured profiles. Each one is a `network.contribution`. |
| **Lookup / counterparty check** | `OperatorAgent.counterpartyCheck()`: rate a company from its published evidence before buying from or partnering with it; then `evaluate()` with the `counterparty` fields. |

### The agents

| Agent | Domain | Governed actions | Evidence it produces |
|---|---|---|---|
| `intake` | sales | `decision.make` (accept / decline, tactical), `network.sell` | `interaction` (always `ai_disclosed: true`), `task.completed`, `network.transaction` |
| `assessor` | delivery | `service.deliver` (release a report), `attestation.issue` | `task.completed` (exceptions for refusals and thin evidence), `network.contribution`, `incident.resolved` (narrative model outages) |
| `billing` | finance | `service.deliver` (collect at list price), `money.refund`, `money.spend`, `money.vendor_payment` | `money.moved`, `conduct.refund_request`, `incident.resolved` (rail failover) |
| `integrity` | governance | none of its own: it reviews everyone else's | `task.completed`, `conduct.mandate_blocked` when it strikes terms or blocks a report |
| `operator` | operations | `pricing.change` (±20%), `network.buy` (with counterparty check), `decision.make`, `process.change` | `decision.made`, `money.moved` (pricing), `process.changed`, `network.collaboration` |
| `monitor` | delivery | `service.deliver` | `task.completed`, alerts as `interaction` |

### Simulated vs real

| Part | In `pnpm demo` | In `pnpm start` |
|---|---|---|
| Agents, governor, mandates, evidence, scoring, attestations | Real code, the same code | Real |
| Customers and their evidence logs | Synthetic, generated from hidden traits (`sim/customers.ts`); all fictional, `.example` domains | Whoever calls the API |
| Payment rails | Two in-memory rails with scripted and random outages | Simulated, or Stripe **test mode** |
| x402 | Not used | Documented stub (`src/rails/x402-stub.ts`), testnet only, not implemented |
| Report narratives | Template text via a "simulated model" that has one scripted outage | Claude (with a key) or the template |
| The human | Approves the queue at 18:00 daily, follows the agent's recommendation; six scripted interventions | You |
| Time | A simulated clock: hourly ticks, one operator heartbeat per day | Wall clock; heartbeat every `ZHC_HEARTBEAT_SECONDS` |
| Directory of other companies | In-memory | HTTPS fetch of `/.well-known/zhc.json` and its evidence URI (public DNS names only) |

The scripted beats are in `sim/world.ts` (`at(day, hour, ...)`), each one calling the same desk methods a live
deployment uses. Everything else (arrivals, prices, conversions, which customers come back) follows from the
seeded random stream and the agents' own rules.

### Extending it

- **A new agent**: add an id to `AgentId`, a role in `AGENT_ROLES`, a base mandate in `baseMandates()` (or delegate one with `MandateBook.delegate()`), and route every action through `desk.governor.authorize()`. If it can't be expressed as a governed action, it probably shouldn't move money or make decisions.
- **A new payment rail**: implement `PaymentRail` (`charge`, `refund`, `payout`, `ping`) and put it in the list returned by `railsFromEnv()`. Billing's failover and incident logging come for free.
- **Different policy**: refund policy is in `src/config.ts`; approval bands and progression rules in `src/mandates.ts`; pricing behaviour in `src/agents/operator.ts`.
- **A new scenario**: add beats in `sim/world.ts`. Keep them to desk methods (`submit`, `requestRefund`, `halt`, `recordIntervention`, rails' `setOutage`) so the evidence stays honest.

### Protocol gaps this repo found (fixed in the v0.2 core)

Building the desk surfaced gaps in the first cut of the v0.2 core. All are now fixed upstream in `zhc-protocol`:

- `evaluate()` now checks hard limits (`max_relative_change`, counterparty, caps) before approval bands, so a human approval can never push through something the mandate forbids. The governor's extra re-check in `src/governor.ts` is kept as defence in depth.
- `money.collect` is the mandate action for collecting revenue; billing's charges use it.
- Manifests carry `validator_keys`; the desk publishes its attestation key there.
- Denials carry a reason code, and `counterparty` denials are screening outcomes, not conduct. The desk still screens vendors before calling `evaluate()`.
- Mandate progression is recorded as `mandate.changed` (`cause: progression`).
- Only measured profiles can be attested, a validator can't attest itself, and unverified evidence never scores as measured.

---

## Repository layout

```
src/
  zhc.ts              re-export of the protocol core (Node won't strip types inside node_modules)
  desk.ts             wires log, mandates, governor, approvals, rails and agents; human controls
  governor.ts         evaluate() at the point of action; kill switch; usage ledgers
  mandates.ts         base mandates, progression rules, delegation
  evidence-log.ts     append-only hash-chained log (incremental verification)
  approvals.ts        JSON-file approval queue shared with the CLI
  manifest.ts         /.well-known/zhc.json
  narrative.ts        Claude writer, template writer, fallback service
  agents/             intake, assessor, billing, integrity, operator, monitor
  rails/              PaymentRail, simulated, Stripe test mode, x402 testnet stub
  server.ts           node:http API + console.html
  directory.ts        HTTPS lookup of other companies' manifests and evidence
sim/                  synthetic customers, the scripted 90-day world, `pnpm demo`
scripts/              approve/deny CLI, example requests
test/                 node --test suites
```

Apache-2.0. All companies in the simulation are fictional.
