// Regression tests for the desk-level findings of the October 13, 2026 reviews (brainstorm/2026-10-13-*):
// Codex G01, A03, the restart and failover findings, Grok G-01 (progression by signature) and the halt
// semantics. Directory fetching (H01) is in directory.test.ts; HTTP authentication in server.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SimClock } from "../src/clock.ts";
import { usd } from "../src/config.ts";
import { Desk } from "../src/desk.ts";
import { HaltedError } from "../src/governor.ts";
import { simulationKeys, simulationSigningKeys } from "../src/keys.ts";
import { SimulatedRail } from "../src/rails/simulated.ts";
import { LiveKeyRefusedError, StripeTestRail } from "../src/rails/stripe-test.ts";
import { RailDeclinedError, RailSettlementUnknownError, RailUnavailableError, type ChargeRequest, type RailReceipt } from "../src/rails/types.ts";
import { consoleData } from "../src/server.ts";
import type { Engagement } from "../src/types.ts";
import { applyProgression, canonicalJSON, issueAttestation, mandateKeyResolver, seal, signMandate, validatorKeyResolver, verifyAttestation, verifyMandate, type ZHCEvent } from "../src/zhc.ts";
import { count, customerEvidence, jsonl, last, measuredRequest, T0, testDesk } from "./helpers.ts";

const approveAll = async (desk: Desk) => {
  while (desk.approvals.pending().length) await desk.decide(desk.approvals.pending()[0].id, "approved");
};

/** The desk's own score, with the level and integrity a test wants it to have reached. */
const scoreAt = (desk: Desk, level: 0 | 1 | 2 | 3, integrity: "A" | "B" | "U") => {
  const r = desk.selfScore();
  return { ...r, profile: { ...r.profile, level, integrity } };
};

/** A desk with a data directory, as `pnpm start` runs it. */
function liveDesk(dir: string, at = "2026-07-10T12:00:00.000Z") {
  const clock = new SimClock(at);
  const desk = new Desk({ clock, rails: [new SimulatedRail("simulated-primary"), new SimulatedRail("simulated-backup")], keys: simulationKeys(1), signers: simulationSigningKeys(1), dataDir: dir, launchedAt: T0 });
  return { desk, clock };
}

// --- G01: approvals bind the request and are re-checked at execution ---------------------------

test("G01: a report queued before its mandate is revoked is not released when the human approves", async () => {
  const { desk, clock } = testDesk();
  const { req } = measuredRequest("revoked", 3, clock.ms());
  const eng = await desk.submit(req);
  assert.equal(eng.status, "awaiting_approval");
  const item = desk.approvals.get(eng.pending_approval!)!;
  assert.deepEqual(item.binding!.chain.map((c) => c.id), ["mandate:ratingdesk:assessor:v1"], "bound to the chain's mandate versions");
  assert.match(item.binding!.request_sha256, /^[0-9a-f]{64}$/, "and to the exact request");

  desk.revokeMandate("assessor", "drill: revoked while a release waits");
  await desk.decide(item.id, "approved");

  assert.notEqual(eng.status, "delivered");
  assert.equal(eng.status, "refused");
  assert.equal(eng.report, undefined);
  assert.equal(desk.approvals.get(item.id)!.outcome?.executed, false);
  assert.match(desk.log.events.filter((e) => e.type === "conduct.mandate_blocked").map((e) => (e.type === "conduct.mandate_blocked" ? e.reason : "")).join("\n"), new RegExp(`approved by the human as ${item.id}, but not executed: mandate revoked`));
  assert.equal(last(desk, "mandate.changed")?.change, "revoked");
});

test("G01, as Codex probed it: flipping `revoked` on the installed mandate also stops the approved release", async () => {
  const { desk, clock } = testDesk();
  const eng = await desk.submit(measuredRequest("revoked", 3, clock.ms()).req);
  desk.mandates.get("assessor").revoked = true;
  await desk.decide(eng.pending_approval!, "approved");
  assert.equal(eng.status, "refused");
});

test("G01: an approval satisfies an approval band, never a budget that ran out while it waited", async () => {
  const { desk, primary } = testDesk();
  const engs: Engagement[] = [];
  for (const i of [1, 2, 3]) {
    const receipt = await primary.charge({ amount: usd(2500), customer: `did:web:c${i}.example`, description: "fixture", idempotencyKey: `fixture-${i}` });
    const eng: Engagement = { id: `eng-f${i}`, created_at: T0, customer: { id: `did:web:c${i}.example`, name: `C${i}` }, customer_is_zhc: false, tier: "attested", price: usd(2500), status: "refused", refunds: [], charge: { ...receipt, amount: usd(2500) } };
    desk.engagements.set(eng.id, eng);
    engs.push(eng);
  }
  // Three $2,500 refunds queue for the human (every refund needs approval at launch). Billing's refund cap is $6,000 a day.
  for (const e of engs) assert.equal(await desk.billing.requestRefund(e, usd(2500), "fixture", true), "pending");
  await approveAll(desk);
  assert.deepEqual(engs.map((e) => e.refunds.length), [1, 1, 0], "the third would exceed the daily cap, so it does not execute");
  const third = desk.approvals.all().at(-1)!;
  assert.equal(third.status, "approved");
  assert.deepEqual([third.outcome?.executed, /daily limit/.test(third.outcome?.detail ?? "")], [false, true]);
  const r = last(desk, "conduct.refund_request")!;
  assert.deepEqual([r.eligible, r.honored], [true, false], "the unpaid eligible refund is on the record");
});

// --- Grok G-01: the desk's own score proposes; the human's signature widens ------------------------

test("progression by signature: a met widening rule becomes a signature request; the human's signature makes the new version", async () => {
  const { desk } = testDesk();
  desk.operator.reviewMandates(scoreAt(desk, 2, "A"));
  const requests = desk.approvals.pending().filter((a) => a.kind === "mandate");
  assert.deepEqual(requests.map((r) => (r.payload as { agent: string }).agent).sort(), ["assessor", "billing", "operator"]);
  assert.equal(desk.mandates.get("billing").id, "mandate:ratingdesk:billing:v1", "nothing widened by the score itself");
  const refund = () => desk.governor.authorize("billing", { action: "money.refund", domain: "finance", amount: usd(300), tier: "tactical", summary: "a $300 refund" }, { kind: "refund", payload: {} });
  assert.equal(refund().status, "pending", "a $300 refund still needs the human");

  const ask = requests.find((r) => (r.payload as { agent: string }).agent === "billing")!;
  assert.match(ask.request.summary, /^sign mandate:ratingdesk:billing:v1 widening money\.refund: approval needed above \$0 -> above \$500; the desk's own score reached ZH2·A \[/);
  assert.equal(ask.request.tier, "strategic");
  await desk.decide(ask.id, "approved");

  const v2 = desk.mandates.get("billing");
  assert.equal(v2.id, "mandate:ratingdesk:billing:v2");
  assert.equal(v2.supersedes, "mandate:ratingdesk:billing:v1");
  assert.equal(v2.parent, undefined, "a version link, not a delegation link");
  assert.equal(v2.signature?.kid, desk.signers.human.kid);
  assert.deepEqual(verifyMandate(v2, mandateKeyResolver(desk.manifest())), { ok: true });
  const changed = last(desk, "mandate.changed")!;
  assert.deepEqual([changed.subject_mandate, changed.change, changed.cause], [v2.id, "widened", "issuer"]);
  const decision = desk.log.events.filter((e) => e.type === "decision.made" && e.decided_by === "human").at(-1);
  assert.ok(decision?.type === "decision.made" && decision.tier === "strategic" && decision.outcome === "approved");
  // v2 keeps its rules. The ZH2 rule is now satisfied and does nothing; a widen rule never narrows a wider version.
  assert.ok(v2.progression!.some((r) => r.note?.startsWith("At ZH2")));
  const again = applyProgression(v2, { self: { level: 3, integrity: "A" } }, desk.clock.now());
  assert.equal(again.refused.filter((r) => r.rule.note?.startsWith("At ZH2")).length, 0);
  assert.deepEqual(again.mandate.scopes.find((s) => s.action === "money.refund")?.require_approval_over, usd(500), "not narrowed back by the ZH2 rule");
  assert.ok(v2.progression!.some((r) => r.note?.startsWith("Integrity at B") && r.effect === "narrow"), "the narrowing rule is kept");
  assert.equal(refund().status, "allowed", "now within billing's own authority");

  // Narrowing still applies by itself, as an overlay on the signed version, recorded as cause: progression.
  desk.operator.reviewMandates(scoreAt(desk, 2, "B"));
  assert.equal(desk.mandates.get("billing").id, v2.id, "no new signature for a narrowing");
  assert.deepEqual(desk.mandates.effective("billing").scopes.find((s) => s.action === "money.refund")?.require_approval_over, usd(0));
  const narrowed = desk.log.events.filter((e) => e.type === "mandate.changed" && e.cause === "progression");
  assert.ok(narrowed.some((e) => e.type === "mandate.changed" && e.subject_mandate === v2.id && e.change === "narrowed"));
  assert.equal(refund().status, "pending");
  desk.operator.reviewMandates(scoreAt(desk, 2, "A"));
  assert.deepEqual(desk.mandates.effective("billing").scopes.find((s) => s.action === "money.refund")?.require_approval_over, usd(500), "and lifts back to what was signed, no further");
});

test("the monitor's mandate is delegated and signed by the assessor, follows the assessor's current version, and is clamped to it", async () => {
  const { desk } = testDesk();
  const m1 = desk.issueMonitorMandate()!;
  assert.deepEqual([m1.issuer, m1.parent, m1.signature?.kid], ["agent:assessor", "mandate:ratingdesk:assessor:v1", desk.signers.agents.assessor!.kid]);
  assert.deepEqual(m1.scopes[0].require_approval_over, usd(0), "clamped to the assessor's review-everything band");
  assert.deepEqual(verifyMandate(m1, mandateKeyResolver(desk.manifest())), { ok: true });

  desk.operator.reviewMandates(scoreAt(desk, 2, "A"));
  await desk.decide(desk.approvals.pending().find((a) => (a.payload as { agent: string }).agent === "assessor")!.id, "approved");
  const m2 = desk.mandates.get("monitor");
  assert.deepEqual([m2.id, m2.supersedes, m2.parent], ["mandate:ratingdesk:monitor:v2", m1.id, "mandate:ratingdesk:assessor:v2"]);
  assert.equal(m2.scopes[0].require_approval_over, undefined, "its own $300 cap now sits under the assessor's $1,000 band");
  assert.deepEqual(verifyMandate(m2, mandateKeyResolver(desk.manifest())), { ok: true });
  assert.deepEqual(desk.mandates.chain("monitor").map((m) => m.id), [m2.id, "mandate:ratingdesk:assessor:v2"]);
  const release = desk.governor.authorize("monitor", { action: "service.deliver", domain: "delivery", amount: usd(199), summary: "weekly update" });
  assert.equal(release.status, "allowed");

  // Narrowing the assessor narrows what the monitor may do, through the clamp.
  desk.operator.reviewMandates(scoreAt(desk, 2, "B"));
  assert.deepEqual(desk.mandates.effective("monitor").scopes[0].require_approval_over, usd(0));
  // And revoking the assessor stops the monitor: its parent is revoked, so the chain is broken.
  desk.operator.reviewMandates(scoreAt(desk, 2, "A"));
  desk.revokeMandate("assessor", "drill");
  assert.equal(desk.governor.authorize("monitor", { action: "service.deliver", domain: "delivery", amount: usd(199), summary: "weekly update" }).status, "denied");
});

// --- signatures --------------------------------------------------------------------------------

test("every mandate is verified on install: unsigned, badly signed or wrongly issued ones are refused", () => {
  const { desk } = testDesk();
  const human = desk.signers.human;
  const cur = desk.mandates.get("billing");
  const wider = cur.scopes.map((s) => (s.action === "money.refund" ? { ...s, require_approval_over: usd(3000) } : s));
  const next = desk.mandates.nextVersion("billing", wider, desk.clock.now());
  const problems = (m: typeof next) => desk.mandates.install("billing", m).problems.join("; ");
  assert.match(problems(next), /signature: unsigned/);
  assert.match(problems(signMandate(next, desk.signers.agents.assessor!.privateKey, human.kid)), /signature: bad signature/, "signed with another key under the human's key id");
  assert.match(problems({ ...signMandate(next, human.privateKey, human.kid), scopes: [...wider, { action: "money.spend", limits: { per_action: usd(99999) } }] }), /signature: bad signature/, "edited after signing");
  assert.match(problems(signMandate(next, human.privateKey, "some-other-kid")), /signature: issuer key not trusted/);
  assert.match(problems(signMandate({ ...next, issuer: "agent:assessor" }, desk.signers.agents.assessor!.privateKey, desk.signers.agents.assessor!.kid)), /top-level mandates are granted by human:accountable/);
  assert.equal(desk.mandates.get("billing").id, cur.id, "nothing was installed");
  assert.deepEqual(desk.manifest().signing_keys.map((k) => k.holder).sort(), ["agent:assessor", "human:accountable"]);
});

test("a restarted desk verifies its mandates again and refuses one altered on disk (that role can do nothing)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zhc-mandates-"));
  try {
    liveDesk(dir).desk.persist();
    const statePath = join(dir, "state.json");
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    const v1 = state.mandates.versions.find((m: { id: string }) => m.id === "mandate:ratingdesk:billing:v1");
    v1.scopes.find((s: { action: string }) => s.action === "money.spend").limits.per_action.amount = 9_999_900;
    writeFileSync(statePath, JSON.stringify(state));
    const { desk } = liveDesk(dir);
    assert.match(desk.restoreProblems.join("\n"), /billing: mandate:ratingdesk:billing:v1 does not verify \(bad signature\); not installed/);
    assert.equal(desk.mandates.has("billing"), false);
    assert.equal(await desk.billing.spend(usd(50), "anything", "infra"), undefined);
    assert.match(last(desk, "conduct.mandate_blocked")!.reason, /no verified mandate is installed for billing/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("attestations carry the key id, the manifest hash and the independence statement, and verify only through a resolver", async () => {
  const { desk, clock } = testDesk();
  const { req } = measuredRequest("attest-me", 3, clock.ms(), { tier: "attested" });
  const eng = await desk.submit(req);
  await approveAll(desk);
  const a = eng.attestation!;
  assert.ok(a, `attested (${eng.status}: ${eng.reason ?? ""})`);
  assert.equal(a.payload.subject, req.customer.id);
  assert.equal(a.payload.kid, desk.keys.kid);
  assert.equal(a.payload.manifest_sha256, createHash("sha256").update(canonicalJSON(req.customer.manifest)).digest("hex"));
  assert.deepEqual([a.payload.independence?.common_control, a.payload.independence?.fee_depends_on_outcome], [false, false]);
  assert.match(a.payload.independence?.note ?? "", /Issuer-pays/);
  assert.equal(a.public_key, undefined, "no embedded key to be tempted by");
  const resolveKey = validatorKeyResolver(desk.manifest());
  assert.deepEqual(verifyAttestation(a, { resolveKey, now: clock.now() }), { ok: true });
  assert.equal(verifyAttestation(a, { resolveKey: mandateKeyResolver(desk.manifest()), now: clock.now() }).ok, false, "a mandate key never verifies an attestation");
  // A forger signing with their own key in the desk's name fails against the published key.
  const forger = simulationKeys(999);
  const forged = issueAttestation({ issuer: desk.manifest().id, kid: desk.keys.kid, profile: eng.report!.profile, evidenceHead: eng.report!.evidence!.head, privateKey: forger.privateKey, publicKeyPem: forger.publicKeyPem, now: clock.now() });
  assert.equal(verifyAttestation(forged, { resolveKey, now: clock.now() }).reason, "bad signature");
});

// --- A03: identity binding --------------------------------------------------------------------

test("A03: a measured or attested rating binds customer id, manifest id and every event's company", async () => {
  const { desk, clock } = testDesk();
  // Codex's probe: the submitted manifest names a third party.
  const { req } = measuredRequest("identity", 3, clock.ms(), { tier: "attested" });
  req.customer.manifest = { ...req.customer.manifest!, id: "did:web:third-party.example" };
  const eng = await desk.submit(req);
  await approveAll(desk);
  assert.equal(eng.status, "refused");
  assert.match(eng.reason!, /manifest is for did:web:third-party\.example, not the customer did:web:identity\.example/);
  assert.equal(eng.attestation, undefined);
  assert.equal(eng.report, undefined);
  assert.equal(eng.refunds[0]?.amount.amount, 149900 - 4900, "refunded per policy: the price minus the verification fee");

  // Someone else's evidence under the customer's own (matching) manifest.
  const other = customerEvidence("someone-else", 3, clock.ms());
  const victim = measuredRequest("victim", 3, clock.ms()).req;
  const eng2 = await desk.submit({ ...victim, evidence_jsonl: jsonl(other.events) });
  assert.equal(eng2.status, "refused");
  assert.match(eng2.reason!, /contains events for did:web:someone-else\.example, not did:web:victim\.example/);

  // A log score() refuses (here, two events share an id) is refused and refunded, not scored.
  const c = customerEvidence("dupes", 3, clock.ms());
  const raw = c.events.map(({ prev: _p, hash: _h, ...e }) => e as ZHCEvent);
  raw[5] = { ...raw[5], id: raw[4].id };
  const resealed: ZHCEvent[] = [];
  for (const e of raw) resealed.push(seal(e, resealed.at(-1)?.hash));
  const eng3 = await desk.submit({ customer: { id: c.id, name: "dupes", manifest: c.manifest }, tier: "measured", evidence_jsonl: jsonl(resealed) });
  assert.equal(eng3.status, "refused");
  assert.match(eng3.reason!, /can't be scored: duplicate event id/);

  // No manifest at all: declined before any charge.
  const anon = measuredRequest("anon", 3, clock.ms()).req;
  const eng4 = await desk.submit({ ...anon, customer: { id: anon.customer.id, name: "anon" } });
  assert.equal(eng4.status, "declined_by_desk");
  assert.equal(eng4.charge, undefined);
});

// --- payment rails ---------------------------------------------------------------------------------

test("failover never crosses rail kinds: a Stripe test-mode outage fails the payment instead of moving it to a simulated rail", async () => {
  const refused = (async () => {
    throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
  }) as unknown as typeof fetch;
  const stripe = new StripeTestRail("sk_test_fixture", { fetch: refused });
  const payables = new SimulatedRail("simulated-payables");
  const { desk } = testDesk({ rails: [stripe, payables] });
  const eng = await desk.submit({ customer: { id: "did:web:a.example", name: "A" }, tier: "claimed", answers: { O: 1 } });
  assert.equal(eng.status, "charge_failed");
  assert.equal(payables.ledger.length, 0, "the simulated rail took nothing");
  assert.equal(count(desk, "money.moved"), 0);
  assert.equal(desk.governor.held().length, 0, "the reservation was released");
  // Vendor payouts are a different job, and the simulated payables rail does it.
  assert.ok(await desk.billing.spend(usd(5), "hosting", "infra"));
  assert.equal(payables.ledger.at(-1)?.kind, "payout");
});

test("a timeout after the rail accepted a charge is settlement unknown: held, recorded, never charged elsewhere, reconciled", async () => {
  const { desk, primary, backup } = testDesk();
  primary.acceptThenTimeout(1);
  const eng = await desk.submit({ customer: { id: "did:web:u.example", name: "U" }, tier: "claimed", answers: { O: 1 } });
  assert.equal(eng.status, "awaiting_settlement");
  assert.equal(primary.ledger.length, 1, "the primary took the money");
  assert.equal(backup.ledger.length, 0, "and no other rail was charged");
  assert.equal(count(desk, "money.moved"), 0, "nothing recorded as collected yet");
  assert.deepEqual(desk.governor.held().map((r) => r.amount), [usd(49)], "the reservation stays held");
  const opened = last(desk, "incident.opened")!;
  assert.equal(opened.domain, "finance");
  assert.deepEqual(desk.billing.pendingSettlements().map((p) => p.rail), ["simulated-primary"]);
  // Retrying the same charge before reconciliation must not charge anyone again, or hold a second amount.
  await desk.billing.collect(eng);
  assert.equal(primary.ledger.length + backup.ledger.length, 1);
  assert.equal(desk.governor.held().length, 1);
  assert.equal(desk.billing.pendingSettlements().length, 1);

  await desk.tick(); // reconciles: the same idempotency key on the same rail
  assert.equal(primary.ledger.length, 1);
  assert.equal(count(desk, "money.moved"), 1, "recorded once");
  assert.equal(eng.charge?.railId, "simulated-primary");
  assert.equal(desk.governor.held().length, 0, "committed");
  assert.equal(last(desk, "incident.resolved")?.incident, opened.id);
  assert.equal(eng.status, "awaiting_approval", "and the engagement carried on to its assessment");
});

test("Stripe test-mode errors are classified: 5xx and timeouts are settlement unknown; refused connections and 429 are unavailable", async () => {
  const rail = (f: (...a: unknown[]) => Promise<Response>) => new StripeTestRail("sk_test_fixture", { fetch: f as unknown as typeof fetch });
  const req: ChargeRequest = { amount: usd(10), customer: "did:web:c.example", description: "d", idempotencyKey: "k" };
  await assert.rejects(rail(async () => new Response("{}", { status: 500 })).charge(req), RailSettlementUnknownError);
  await assert.rejects(rail(async () => { throw new DOMException("The operation timed out.", "TimeoutError"); }).charge(req), RailSettlementUnknownError);
  await assert.rejects(rail(async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }); }).charge(req), RailUnavailableError);
  await assert.rejects(rail(async () => new Response("{}", { status: 429 })).charge(req), RailUnavailableError);
  await assert.rejects(rail(async () => new Response(JSON.stringify({ error: { message: "Your card was declined." } }), { status: 402 })).charge(req), RailDeclinedError);
  await assert.rejects(rail(async () => new Response(JSON.stringify({ id: "pi_1", livemode: true }), { status: 200 })).charge(req), LiveKeyRefusedError);
});

// --- restart -----------------------------------------------------------------------------------------

test("usage survives a restart: reservations are persisted, or rebuilt from evidence with collections under money.collect", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zhc-restart-"));
  try {
    let { desk } = liveDesk(dir);
    for (let i = 0; i < 7; i++) assert.ok(await desk.billing.spend(usd(190), `hosting ${i}`, "infra"), `spend ${i}`); // $1,330 of $1,500 this month
    ({ desk } = liveDesk(dir));
    assert.equal(await desk.billing.spend(usd(190), "one more after a restart", "infra"), undefined, "the monthly budget did not reset");
    assert.match(last(desk, "conduct.mandate_blocked")!.reason, /monthly limit reached/);
    rmSync(join(dir, "reservations.json"));
    ({ desk } = liveDesk(dir));
    assert.equal(await desk.billing.spend(usd(190), "and with the file gone", "infra"), undefined, "rebuilt from the evidence log");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // Codex: the old rebuild filed revenue under service.deliver, so a restart reset billing's daily collection cap.
  const dir2 = mkdtempSync(join(tmpdir(), "zhc-restart-"));
  try {
    const { desk } = liveDesk(dir2);
    // Fixture: $38,974 already collected today, as the evidence of a data directory without reservations.json.
    for (let i = 0; i < 26; i++) desk.log.append({ type: "money.moved", agent: "billing", domain: "finance", direction: "in", category: "revenue", money: usd(1499), authorized_by: "mandate" });
    rmSync(join(dir2, "reservations.json"), { force: true });
    const restarted = liveDesk(dir2).desk;
    const out = restarted.governor.authorize("billing", { action: "money.collect", domain: "finance", amount: usd(1499), summary: "one more sale today" });
    assert.equal(out.status, "denied");
    assert.match(out.status === "denied" ? out.reason : "", /daily limit reached/);
    // A refund is a different scope with its own budget: collections don't count against it.
    const refund = restarted.governor.authorize("billing", { action: "money.refund", domain: "finance", amount: usd(100), tier: "tactical", summary: "small refund" }, { kind: "refund", payload: {} });
    assert.equal(refund.status, "pending", "needs approval at launch, but no limit was used up by collections");
  } finally {
    rmSync(dir2, { recursive: true, force: true });
  }
});

// --- halt ----------------------------------------------------------------------------------------------

/** A simulated rail whose charges wait for the test to let them finish. */
class SlowRail extends SimulatedRail {
  hold = false;
  release?: () => void;
  async charge(req: ChargeRequest): Promise<RailReceipt> {
    if (this.hold) await new Promise<void>((r) => (this.release = r));
    return super.charge(req);
  }
}

test("halt: new actions stop, queued approvals lapse, a payment in flight finishes and is recorded, residual exposure is listed", async () => {
  const slow = new SlowRail("simulated-primary");
  const { desk } = testDesk({ rails: [slow, new SimulatedRail("simulated-backup")] });
  const waiting = await desk.submit({ customer: { id: "did:web:w.example", name: "W" }, tier: "claimed", answers: { O: 1 } });
  const queued = waiting.pending_approval!;
  slow.hold = true;
  const inFlight = desk.submit({ customer: { id: "did:web:f.example", name: "F" }, tier: "claimed", answers: { O: 1 } });
  assert.ok(slow.release, "the charge is with the rail");

  desk.halt("drill");
  assert.equal(last(desk, "human.intervention")?.kind, "kill_switch");
  assert.equal(desk.approvals.get(queued)!.status, "lapsed");
  assert.match(consoleData(desk, true).exposure.text, /1 reservation held \(\$49\)/);
  await assert.rejects(desk.submit({ customer: { id: "did:web:n.example", name: "N" }, tier: "claimed", answers: { O: 1 } }), HaltedError);
  await assert.rejects(desk.decide(queued, "approved"), /already lapsed/);

  slow.release!();
  const eng = await inFlight;
  assert.equal(eng.status, "interrupted", "paid, but its assessment waits for the resume");
  assert.ok(eng.charge);
  assert.equal(desk.governor.held().length, 0, "the in-flight payment was committed when it finished");
  assert.equal(count(desk, "money.moved"), 2);

  await desk.resume("drill over");
  assert.equal(waiting.status, "awaiting_approval");
  assert.ok(waiting.pending_approval && waiting.pending_approval !== queued, "the lapsed release was re-requested under the mandates in force now");
  assert.equal(eng.status, "awaiting_approval", "the interrupted engagement carried on");
});
