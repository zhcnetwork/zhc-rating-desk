// Concurrency, restart and input-validation cases found in a review of the 0.2.1 changes: an approval executes
// at most once, settled payments are saved even while halted, a halted desk resumes after a restart, malformed
// refunds are rejected, and the approval file is a shared, re-read record.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApprovalQueue } from "../src/approvals.ts";
import { SimClock } from "../src/clock.ts";
import { usd } from "../src/config.ts";
import { Desk } from "../src/desk.ts";
import { BadRequestError } from "../src/agents/intake.ts";
import { simulationKeys, simulationSigningKeys } from "../src/keys.ts";
import { SimulatedRail } from "../src/rails/simulated.ts";
import type { Money } from "../src/zhc.ts";
import type { RailReceipt } from "../src/rails/types.ts";
import type { Engagement } from "../src/types.ts";
import { count, last, T0, testDesk } from "./helpers.ts";

/** A simulated rail whose refunds wait for the test to let them finish. */
class SlowRefunds extends SimulatedRail {
  hold = false;
  waiting: (() => void)[] = [];
  async refund(chargeId: string, amount: Money, key: string): Promise<RailReceipt> {
    if (this.hold) await new Promise<void>((r) => this.waiting.push(r));
    return super.refund(chargeId, amount, key);
  }
}

async function paidEngagement(desk: Desk, rail: SimulatedRail, id: string, amount = usd(1000)): Promise<Engagement> {
  const receipt = await rail.charge({ amount, customer: `did:web:${id}.example`, description: "fixture", idempotencyKey: `fixture-${id}` });
  const eng: Engagement = { id, created_at: T0, customer: { id: `did:web:${id}.example`, name: id }, customer_is_zhc: false, tier: "attested", price: amount, status: "refused", refunds: [], charge: { ...receipt, amount } };
  desk.engagements.set(id, eng);
  return eng;
}

function liveDesk(dir: string, rails = [new SimulatedRail("simulated-primary"), new SimulatedRail("simulated-backup")]) {
  const clock = new SimClock("2026-07-10T12:00:00.000Z");
  return { clock, rails, desk: new Desk({ clock, rails, keys: simulationKeys(1), signers: simulationSigningKeys(1), dataDir: dir, launchedAt: T0 }) };
}

test("an approved item executes once, even when decisions and ticks overlap", async () => {
  const slow = new SlowRefunds("simulated-primary");
  const { desk } = testDesk({ rails: [slow, new SimulatedRail("simulated-backup")] });
  const a = await paidEngagement(desk, slow, "eng-a");
  const b = await paidEngagement(desk, slow, "eng-b");
  for (const e of [a, b]) assert.equal(await desk.billing.requestRefund(e, usd(400), "fixture", true), "pending");
  const [qa, qb] = desk.approvals.pending();
  slow.hold = true;
  // Two decisions arrive (HTTP and CLI) while a tick is also processing the queue.
  const runs = [desk.decide(qa.id, "approved"), desk.tick(), desk.decide(qb.id, "approved"), desk.processApprovals()];
  for (let i = 0; i < 20 && slow.waiting.length === 0; i++) await new Promise((r) => setImmediate(r));
  while (slow.waiting.length) {
    slow.waiting.shift()!();
    await new Promise((r) => setImmediate(r));
  }
  await Promise.all(runs);
  assert.equal(slow.ledger.filter((x) => x.kind === "refund").length, 2, "one refund per approval");
  assert.deepEqual([a.refunds.length, b.refunds.length], [1, 1]);
  assert.equal(desk.log.events.filter((e) => e.type === "decision.made" && e.decided_by === "human").length, 2, "one decision record per approval");
});

test("the kill switch does not lapse an approval that is already executing, and resume does not ask for it again", async () => {
  const slow = new SlowRefunds("simulated-primary");
  const { desk } = testDesk({ rails: [slow, new SimulatedRail("simulated-backup")] });
  const eng = await paidEngagement(desk, slow, "eng-k");
  await desk.billing.requestRefund(eng, usd(400), "fixture", true);
  const item = desk.approvals.pending()[0];
  slow.hold = true;
  const deciding = desk.decide(item.id, "approved");
  for (let i = 0; i < 20 && slow.waiting.length === 0; i++) await new Promise((r) => setImmediate(r));
  assert.equal(slow.waiting.length, 1, "the refund is with the rail");
  desk.halt("drill");
  assert.notEqual(desk.approvals.get(item.id)!.status, "lapsed", "an item being executed is not lapsed");
  slow.waiting.shift()!();
  await deciding.catch(() => undefined);
  assert.equal(eng.refunds.length, 1);
  await desk.resume("drill over");
  assert.equal(desk.approvals.pending().length, 0, "nothing re-requested");
  assert.equal(slow.ledger.filter((x) => x.kind === "refund").length, 1);
});

test("a payment reconciled while halted is saved at once, so a restart doesn't settle it twice", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zhc-reconcile-"));
  try {
    const first = liveDesk(dir);
    (first.rails[0] as SimulatedRail).acceptThenTimeout(1);
    const eng = await first.desk.submit({ customer: { id: "did:web:r.example", name: "R" }, tier: "claimed", answers: { O: 1 } });
    assert.equal(eng.status, "awaiting_settlement");
    first.desk.halt("drill");
    await first.desk.tick(); // reconciles even while halted
    assert.equal(count(first.desk, "money.moved"), 1);
    assert.equal(first.desk.billing.pendingSettlements().length, 0);
    const state = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
    assert.deepEqual(state.billing.pending, [], "the settled reconciliation is gone from disk too");

    const second = liveDesk(dir);
    assert.ok(second.desk.halted, "still halted after the restart");
    await second.desk.tick();
    assert.equal(count(second.desk, "money.moved"), 1, "not recorded again");
    assert.equal((second.rails[0] as SimulatedRail).ledger.length, 0, "and no rail was charged again");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a desk restarted halted stays halted; if HALT was deleted while it was down, the first tick resumes it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zhc-halt-"));
  try {
    const first = liveDesk(dir);
    const eng = await first.desk.submit({ customer: { id: "did:web:h.example", name: "H" }, tier: "claimed", answers: { O: 1 } });
    const queued = eng.pending_approval!;
    first.desk.halt("drill");
    assert.ok(existsSync(join(dir, "HALT")));

    const again = liveDesk(dir).desk;
    assert.equal(again.halted?.reason, "drill");
    await again.tick();
    assert.ok(again.halted, "the HALT file is still there");
    assert.equal(count(again, "human.intervention"), 1, "the restart did not record a second halt");

    rmSync(join(dir, "HALT"));
    const third = liveDesk(dir).desk;
    await third.tick();
    assert.equal(third.halted, undefined);
    const e = third.engagements.get(eng.id)!;
    assert.equal(e.status, "awaiting_approval");
    assert.ok(e.pending_approval && e.pending_approval !== queued, "the lapsed release was re-requested");
    assert.equal(third.approvals.get(queued)!.status, "lapsed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a malformed or excessive refund request is rejected, not recorded as an eligible refund left unpaid", async () => {
  const { desk, primary } = testDesk();
  const eng = await paidEngagement(desk, primary, "eng-r", usd(499));
  for (const amount of [{ amount: -1, currency: "USD" }, { amount: 1.5, currency: "USD" }, { amount: 100, currency: "EUR" }, { amount: 0, currency: "USD" }, { amount: 100 } as Money]) {
    await assert.rejects(desk.requestRefund(eng.id, amount, "x"), BadRequestError, JSON.stringify(amount));
  }
  assert.equal(count(desk, "conduct.refund_request"), 0, "nothing on the conduct record");
  // More than is left to refund is a valid request, but not an eligible one.
  assert.equal(await desk.requestRefund(eng.id, usd(400), "first"), "pending");
  assert.equal(desk.refundableLeft(eng), 9900, "what is queued counts against what is left");
  assert.equal(await desk.requestRefund(eng.id, usd(200), "second"), "pending");
  assert.equal((desk.approvals.pending().at(-1)!.payload as { eligible: boolean }).eligible, false);
});

test("the queue file is re-read before every write, so a decision the CLI wrote meanwhile survives", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zhc-queue-"));
  try {
    const slow = new SlowRefunds("simulated-primary");
    const { desk } = liveDesk(dir, [slow, new SimulatedRail("simulated-backup")]);
    const a = await paidEngagement(desk, slow, "eng-qa");
    await desk.billing.requestRefund(a, usd(400), "fixture", true);
    const b = await desk.submit({ customer: { id: "did:web:qb.example", name: "QB" }, tier: "claimed", answers: { O: 1 } });
    const [itemA, itemB] = [desk.approvals.pending()[0].id, b.pending_approval!];
    const cli = new ApprovalQueue(join(dir, "approvals.json"));
    cli.resolve(itemA, "approved", "human:accountable", "2026-07-10T12:01:00.000Z");
    slow.hold = true;
    const processing = desk.processApprovals(); // the server takes A to the rail...
    for (let i = 0; i < 20 && slow.waiting.length === 0; i++) await new Promise((r) => setImmediate(r));
    assert.equal(slow.waiting.length, 1);
    cli.resolve(itemB, "approved", "human:accountable", "2026-07-10T12:01:05.000Z"); // ...while the CLI approves B
    slow.waiting.shift()!();
    await processing; // the server records A's outcome
    assert.equal(new ApprovalQueue(join(dir, "approvals.json")).get(itemB)!.status, "approved", "B was not reverted to pending");
    await desk.processApprovals();
    assert.equal(desk.engagements.get(b.id)!.status, "delivered");
    assert.equal(a.refunds.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an approval record edited after it was queued does not execute", async () => {
  const { desk, primary } = testDesk();
  const eng = await paidEngagement(desk, primary, "eng-t", usd(499));
  await desk.billing.requestRefund(eng, usd(100), "fixture", true);
  const item = desk.approvals.pending()[0];
  (item.payload as { amount: Money }).amount = usd(450); // the request says $100; the payload now says $450
  await desk.decide(item.id, "approved");
  assert.equal(eng.refunds.length, 0);
  assert.match(last(desk, "conduct.mandate_blocked")!.reason, /the approval record was changed after it was queued/);
});

test("a restored mandate that no longer verifies disables only its role; the desk still starts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zhc-intake-"));
  try {
    liveDesk(dir).desk.persist();
    const path = join(dir, "state.json");
    const state = JSON.parse(readFileSync(path, "utf8"));
    state.mandates.versions.find((m: { id: string }) => m.id === "mandate:ratingdesk:intake:v1").scopes[0].tier_max = "strategic";
    writeFileSync(path, JSON.stringify(state));
    const { desk } = liveDesk(dir);
    assert.equal(desk.mandates.has("intake"), false);
    assert.equal(desk.mandates.has("billing"), true);
    const eng = await desk.submit({ customer: { id: "did:web:i.example", name: "I" }, tier: "claimed", answers: { O: 1 } });
    assert.equal(eng.status, "declined_by_desk", "intake can't accept anything without a verified mandate");
    assert.equal(eng.charge, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an older reservations.json, with a separate scope map, is migrated and still counts per scope", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zhc-migrate-"));
  try {
    const first = liveDesk(dir).desk;
    for (let i = 0; i < 7; i++) assert.ok(await first.billing.spend(usd(190), `hosting ${i}`, "infra")); // $1,330 of $1,500
    // Rewrite the file in the 0.2.1-pre shape: { next, reservations (no scopes), scopes: id -> mandate -> scope }.
    const path = join(dir, "reservations.json");
    const saved = JSON.parse(readFileSync(path, "utf8")) as { next: number; reservations: { id: string; mandates: string[]; scopes?: string[] }[] };
    const map: Record<string, Record<string, string>> = {};
    for (const r of saved.reservations) {
      if (!r.scopes) continue;
      map[r.id] = Object.fromEntries(r.mandates.map((m, i) => [m, r.scopes![i]]));
      delete r.scopes;
    }
    writeFileSync(path, JSON.stringify({ next: saved.next, reservations: saved.reservations, scopes: map }));

    const { desk } = liveDesk(dir);
    assert.equal(await desk.billing.spend(usd(190), "after the migration", "infra"), undefined, "the spend budget still counts the old spends");
    assert.match(last(desk, "conduct.mandate_blocked")!.reason, /monthly limit reached/);
    const sale = desk.governor.authorize("billing", { action: "money.collect", domain: "finance", amount: usd(1499), summary: "a sale" });
    assert.equal(sale.status, "allowed", "and only against the spend scope: collections have their own budget");
    const migrated = JSON.parse(readFileSync(path, "utf8")) as { reservations: { scopes?: string[] }[]; scopes?: unknown };
    assert.equal(migrated.scopes, undefined);
    assert.ok(migrated.reservations.every((r) => Array.isArray(r.scopes)), "rewritten with scopes inside each reservation");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
