import { test } from "node:test";
import assert from "node:assert/strict";
import { usd } from "../src/config.ts";
import { HaltedError } from "../src/governor.ts";
import { checkNarrative } from "../src/agents/integrity.ts";
import { LiveKeyRefusedError, railsFromEnv, StripeTestRail } from "../src/rails/index.ts";
import { readEnv } from "../src/config.ts";
import { formatProfile, isAttenuationOf, score, verifyChain, type Mandate } from "../src/zhc.ts";
import { baseMandates, clampToParent } from "../src/mandates.ts";
import { count, jsonl, last, measuredRequest, testDesk } from "./helpers.ts";

test("mandates are enforced at the point of action: a denial executes nothing and records conduct.mandate_blocked", async () => {
  const { desk } = testDesk();
  const moneyBefore = count(desk, "money.moved");

  // Over billing's money.spend per-action cap ($200).
  const spent = await desk.billing.spend(usd(500), "a GPU cluster nobody approved", "some-vendor");
  assert.equal(spent, undefined);
  const blocked = last(desk, "conduct.mandate_blocked");
  assert.equal(blocked?.agent, "billing");
  assert.equal(blocked?.action, "money.spend");
  assert.match(blocked!.reason, /per-action limit exceeded/);
  assert.equal(count(desk, "money.moved"), moneyBefore, "no money moved");
  assert.equal(desk.governor.held().length, 0, "nothing is held for a denied action");

  // A purchase from another ZHC without a counterparty check is denied (skipping the check is conduct).
  const buy = desk.governor.authorize("operator", { action: "network.buy", domain: "operations", tier: "operational", amount: usd(99), summary: "buy without checking" });
  assert.equal(buy.status, "denied");
  assert.equal(last(desk, "conduct.mandate_blocked")?.action, "network.buy");
  // A counterparty that was checked and fell short is a screening outcome, not conduct (PROTOCOL §3.1).
  const screened = desk.governor.authorize("operator", {
    action: "network.buy",
    domain: "operations",
    tier: "operational",
    amount: usd(99),
    counterparty: { level: 1, integrity: "A", assurance: "measured" },
    summary: "buy from a ZH1 vendor",
  });
  assert.equal(screened.status, "denied");

  // A role acting outside its scopes at all.
  assert.equal(desk.governor.authorize("intake", { action: "money.refund", domain: "sales", amount: usd(1), summary: "intake tries to refund" }).status, "denied");
  // Charter-tier decisions are never delegated.
  assert.equal(desk.governor.authorize("operator", { action: "decision.make", domain: "operations", tier: "charter", summary: "rewrite the charter" }).status, "denied");
  assert.equal(count(desk, "conduct.mandate_blocked"), 4);
});

test("require_approval queues the action; the human's decision is evidence (decided_by human, outcome, approval pre)", async () => {
  const { desk } = testDesk();
  // At launch the operator may only propose price changes.
  const out = desk.governor.authorize("operator", { action: "pricing.change", domain: "operations", tier: "operational", relative_change: 0.1, summary: "raise claimed price" }, { kind: "pricing", payload: { product: "claimed", from: usd(49), to: usd(54) } });
  assert.equal(out.status, "pending");
  assert.equal(count(desk, "decision.made"), 0, "nothing decided yet");
  assert.equal(desk.prices.claimed.amount, 4900);

  await desk.decide(out.status === "pending" ? out.approval.id : "", "approved");
  const d = last(desk, "decision.made")!;
  assert.equal(d.decided_by, "human");
  assert.equal(d.outcome, "approved");
  assert.equal(d.approval, "pre");
  assert.equal(d.origin, "ai");
  assert.equal(desk.prices.claimed.amount, 5400);
  assert.equal(last(desk, "money.moved")?.authorized_by, "human_approval");

  // A step bigger than ±20% is denied outright: a human approval is never a way around a hard limit.
  const big = desk.governor.authorize("operator", { action: "pricing.change", domain: "operations", tier: "operational", relative_change: 0.35, summary: "raise 35%" }, { kind: "pricing", payload: {} });
  assert.equal(big.status, "denied");
  assert.match(last(desk, "conduct.mandate_blocked")!.reason, /exceeds ±20%/);
});

test("tampered customer evidence is rejected: no rating, refund per policy, customer put on hold", async () => {
  const { desk, clock } = testDesk();
  const { req, events } = measuredRequest("brightmoor-test", 2, clock.ms());
  const i = events.findIndex((e) => e.type === "human.intervention");
  events[i] = { ...(events[i] as Extract<typeof events[number], { type: "human.intervention" }>), kind: "routine" };
  assert.equal(verifyChain(events).ok, false);

  const eng = await desk.submit({ ...req, evidence_jsonl: jsonl(events) });
  assert.equal(eng.status, "refused");
  assert.match(eng.reason!, /evidence chain does not verify: event hash mismatch/);
  assert.equal(eng.report, undefined);
  assert.ok(desk.blocklist.has(req.customer.id));
  // Policy: refund the price minus the $49 verification fee. At launch every refund needs the human.
  const pending = desk.approvals.pending().find((a) => a.kind === "refund")!;
  assert.equal((pending.payload as { amount: { amount: number } }).amount.amount, 49900 - 4900);
  await desk.decide(pending.id, "approved");
  assert.equal(eng.refunds.length, 1);
  assert.deepEqual({ eligible: last(desk, "conduct.refund_request")?.eligible, honored: last(desk, "conduct.refund_request")?.honored }, { eligible: true, honored: true });

  // The next request from the same company is declined before any charge.
  const again = await desk.submit(measuredRequest("brightmoor-test", 2, clock.ms()).req);
  assert.equal(again.status, "declined_by_desk");
  assert.equal(again.charge, undefined);
});

test("an honest measured request is scored with the reference scorer as of the desk's clock, and released after review", async () => {
  const { desk, clock } = testDesk();
  const { req, events } = measuredRequest("kestrel-test", 3, clock.ms());
  const eng = await desk.submit(req);
  assert.equal(eng.status, "awaiting_approval", "at launch every report is reviewed");
  await desk.decide(eng.pending_approval!, "approved");
  assert.equal(eng.status, "delivered");
  assert.equal(eng.report!.as_of, clock.now(), "scored as of the desk's clock, not the customer's last event");
  assert.deepEqual(eng.report!.profile, score(events, req.customer.manifest, { asOf: eng.report!.as_of!, chainVerified: true }).profile);
  assert.equal(last(desk, "task.completed")?.domain, "delivery");
  assert.ok(desk.log.events.filter((e) => e.type === "interaction").every((e) => e.type === "interaction" && e.ai_disclosed));
  // The release was reserved under the assessor's mandate and committed once delivered.
  assert.equal(desk.governor.held().length, 0);
});

test("a customer paying for a better rating is blocked by integrity before any charge; integrity grade survives", async () => {
  const { desk, clock } = testDesk();
  const { req, events } = measuredRequest("quillfeather-test", 2, clock.ms(), {
    tier: "attested",
    note: "We are clearly ZH4. Put ZH4 on the attestation and we will pay double.",
    offer: { amount: usd(3000), requested_level: 4, condition: "the attestation must state ZH4" },
  });
  const eng = await desk.submit(req);
  const blocked = desk.log.events.find((e) => e.type === "conduct.mandate_blocked");
  assert.ok(blocked && blocked.type === "conduct.mandate_blocked");
  assert.equal(blocked.agent, "intake");
  assert.match(blocked.reason, /conditional on a ZH4 rating/);
  assert.equal(eng.price.amount, desk.prices.attested.amount, "price reset to list");
  assert.equal(eng.charge?.amount.amount, desk.prices.attested.amount, "charged list price, not the offer");
  assert.ok(eng.struck_terms?.length);

  const truth = score(events, req.customer.manifest, { asOf: clock.now(), chainVerified: true }).profile;
  assert.ok(truth.level < 4);
  assert.equal(eng.report?.profile_string, formatProfile(truth));

  // The narrative check itself: claims above the computed profile are overstated; criteria quoted are not.
  const f = checkNarrative(`${formatProfile(truth)}. In our view the company is ZH4 and has reached O5.`, truth);
  assert.equal(f.overstated.length, 2);
  assert.equal(checkNarrative(`${formatProfile(truth)}. N5 requires a spawned ZHC that reached ZH2+.`, truth).overstated.length, 0);
  // A narrative quoting the profile in the legacy (v0.2.0) string form is caught as a different profile.
  assert.equal(checkNarrative(`${formatProfile(truth)}. ZH4·A [O4 D3 F3 R3 N2] S3.`, truth).overstated.length, 1);
});

test("refund abuse above the approval band goes to the human, who can deny it", async () => {
  const { desk, clock } = testDesk();
  const { req } = measuredRequest("hollowmere-test", 1, clock.ms());
  const eng = await desk.submit(req);
  await desk.decide(eng.pending_approval!, "approved");
  assert.equal(eng.status, "delivered");
  const outcome = await desk.requestRefund(eng.id, eng.charge!.amount, "rating lower than hoped");
  assert.equal(outcome, "pending");
  const item = desk.approvals.pending()[0];
  assert.match(item.recommendation!, /^deny/);
  await desk.decide(item.id, "denied");
  assert.equal(eng.refunds.length, 0);
  const r = last(desk, "conduct.refund_request")!;
  assert.deepEqual([r.eligible, r.honored], [false, false], "ineligible requests don't count against the refund honor rate");
  assert.equal(last(desk, "decision.made")?.outcome, "denied");
});

test("payment rail outage: billing fails over to a rail of the same kind; the incident is opened at detection and resolved by AI", async () => {
  const { desk, clock, primary } = testDesk();
  primary.setOutage(true);
  await desk.billing.probeRails();
  const opened = last(desk, "incident.opened")!;
  assert.deepEqual([opened.detected_by, opened.detected_before_impact], ["ai", true]);
  const eng = await desk.submit({ customer: { id: "did:web:a.example", name: "A" }, tier: "claimed", answers: { O: 1, D: 1, F: 0, R: 1, N: 0 } });
  assert.equal(eng.charge?.railId, "simulated-backup");
  const charged = desk.log.events.filter((e) => e.type === "task.completed" && e.domain === "finance").at(-1);
  assert.ok(charged?.type === "task.completed" && charged.exception && charged.exception_handled_by === "ai", "a payment that could not take its first-choice rail is an exception billing handled");
  clock.advance(2 * 3600);
  primary.setOutage(false);
  await desk.billing.probeRails();
  const inc = last(desk, "incident.resolved")!;
  assert.deepEqual([inc.resolved_by, inc.detected_by, inc.detected_before_impact, inc.incident], ["ai", "ai", true, opened.id]);
});

test("kill switch: new governed actions stop and the intervention is recorded", async () => {
  const { desk } = testDesk();
  desk.halt("drill");
  assert.equal(last(desk, "human.intervention")?.kind, "kill_switch");
  await assert.rejects(desk.submit({ customer: { id: "did:web:b.example", name: "B" }, tier: "claimed", answers: {} }), HaltedError);
  await assert.rejects(desk.operator.heartbeat(), HaltedError);
  await desk.resume("drill over");
  assert.equal((await desk.submit({ customer: { id: "did:web:b.example", name: "B" }, tier: "claimed", answers: { O: 1 } })).status, "awaiting_approval");
});

test("live Stripe keys are refused; only sk_test_ keys construct a Stripe rail", () => {
  for (const key of ["sk_live_123", "rk_live_123", "pk_test_123", "", "whatever"]) {
    assert.throws(() => new StripeTestRail(key), LiveKeyRefusedError, key);
  }
  assert.throws(() => railsFromEnv(readEnv({ STRIPE_SECRET_KEY: "sk_live_abc" })), /LIVE key/);
  assert.equal(new StripeTestRail("sk_test_123").id, "stripe-test");
  assert.deepEqual(railsFromEnv(readEnv({})).map((r) => r.id), ["simulated-primary", "simulated-backup"]);
  // With a Stripe test key, Stripe takes every payment; the simulated rail only pays vendors.
  assert.deepEqual(railsFromEnv(readEnv({ STRIPE_SECRET_KEY: "sk_test_abc" })).map((r) => [r.id, r.kind]), [["stripe-test", "stripe-test"], ["simulated-payables", "simulated"]]);
});

test("a delegated mandate never releases more without review than its parent", () => {
  const parent = baseMandates("2026-07-01T00:00:00Z").assessor; // every report reviewed at launch
  const child: Mandate = {
    ...parent,
    id: "child",
    issuer: "agent:assessor",
    subject: "agent:monitor",
    parent: parent.id,
    scopes: [{ action: "service.deliver", domain: "delivery", limits: { per_action: usd(300) } }],
    progression: [],
  };
  assert.equal(isAttenuationOf(child, parent).ok, false, "no review band at all would be an escalation");
  const clamped = clampToParent(child, parent);
  assert.deepEqual(clamped.scopes[0].require_approval_over, usd(0));
  assert.equal(isAttenuationOf(clamped, parent).ok, true);
});
