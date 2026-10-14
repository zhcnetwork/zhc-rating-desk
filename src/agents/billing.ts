// billing (domain: finance): a rule-based role. Collects payment, issues refunds under the refund policy, pays
// vendors and operating costs.
//
// Every money movement is reserved by the governor first and committed only once the rail confirms it.
// Payment rails:
//  - Failover only between rails of the same kind (simulated <-> simulated, Stripe test <-> Stripe test), never
//    from Stripe to a simulated rail: that would mark a payment collected that no processor collected.
//  - A rail that may have accepted a request but did not answer (a timeout after sending, a processor 5xx) leaves
//    the settlement unknown. Billing records an incident, keeps the reservation held, does not try another rail,
//    and reconciles on every tick by repeating the same request with the same idempotency key on the same rail.
import { fmtMoney, REFUND_POLICY, type AgentId } from "../config.ts";
import type { ApprovalDecision, Desk } from "../desk.ts";
import { HaltedError } from "../governor.ts";
import { RailDeclinedError, RailSettlementUnknownError, RailUnavailableError, type PaymentRail, type RailReceipt } from "../rails/types.ts";
import type { Engagement } from "../types.ts";
import type { Money, ZHCEvent } from "../zhc.ts";

const HEALTH_PROBE_S = 3600;

interface MoneyOp {
  kind: "charge" | "refund" | "payout";
  /** Idempotency key: the same key on the same rail never moves money twice. */
  key: string;
  amount: Money;
  customer?: string;
  description?: string;
  chargeId?: string;
  to?: string;
  /** Start on this rail (refunds go back to the rail that took the payment). */
  railId?: string;
}

type ExecResult =
  | { status: "settled"; receipt: RailReceipt; failedOver: boolean }
  | { status: "unknown"; railId: string; error: string; duplicate?: boolean }
  | { status: "failed"; error: string };

/** What to record once a money operation settles (or definitely doesn't). */
type FollowUp =
  | { type: "engagement-charge"; engagement: string; authorizedBy: "mandate" | "human_approval"; touch: "none" | "approval" }
  | { type: "subscription"; customer: { id: string; name: string; isZhc: boolean }; period: string }
  | { type: "refund"; engagement: string; eligible: boolean; authorizedBy: "mandate" | "human_approval"; touch: "none" | "approval" }
  | { type: "spend"; what: string; payee: string; product?: string }
  | { type: "vendor"; vendor: { id: string; isZhc: boolean; service: string }; period: string };

interface PendingSettlement {
  id: string;
  op: MoneyOp;
  railId: string;
  reservation?: string;
  follow: FollowUp;
  /** The incident.opened event for this unknown settlement. */
  incident: ZHCEvent;
}

export class BillingAgent {
  readonly id: AgentId = "billing";
  #desk: Desk;
  /** Rails currently believed down, with when they went down, when we last probed them, and the open incident. */
  #down = new Map<string, { since: number; probed: number; impacted: boolean; incident: ZHCEvent }>();
  #lastRailIncident?: string;
  #pending: PendingSettlement[] = [];
  #seq = 0;

  constructor(desk: Desk) {
    this.#desk = desk;
  }

  #mandate(): string {
    return this.#desk.mandates.get(this.id).id;
  }

  // --- revenue ---------------------------------------------------------------

  /** Charge the customer for an engagement at its (integrity-reviewed) price. */
  async collect(eng: Engagement): Promise<void> {
    const d = this.#desk;
    const out = d.governor.authorize(
      this.id,
      { action: "money.collect", domain: "finance", amount: eng.price, summary: `charge ${eng.customer.name} ${fmtMoney(eng.price)} for ${eng.id}` },
      { kind: "charge", payload: { engagement: eng.id } },
    );
    if (out.status === "denied") {
      eng.status = "charge_failed";
      eng.reason = `billing may not collect this amount: ${out.reason}`;
      return;
    }
    if (out.status === "pending") {
      eng.status = "awaiting_approval";
      eng.pending_approval = out.approval.id;
      return;
    }
    await this.#charge(eng, "mandate", "none", out.reservation);
  }

  /** Collect, then go on to the assessment once paid. Used when a lapsed charge approval is re-requested. */
  async collectThenAssess(eng: Engagement): Promise<void> {
    await this.collect(eng);
    await this.#afterCharge(eng);
  }

  async onChargeDecision(eng: Engagement, dec: ApprovalDecision): Promise<void> {
    const d = this.#desk;
    eng.pending_approval = undefined;
    if (!dec.approved || !dec.executed) {
      eng.status = "declined_by_desk";
      if (dec.approved) eng.reason = `the charge was approved, but billing's current mandate does not allow it (${dec.reason})`;
      else if (dec.item.status === "expired") eng.reason = "no human decision on this charge arrived within the escalation timeout";
      else eng.reason = "the accountable human declined to collect this payment";
      d.log.append({ type: "task.completed", agent: this.id, domain: "finance", actor: "ai", touch: "approval" });
      d.governor.release(dec.reservation);
      await this.#afterCharge(eng);
      return;
    }
    await this.#charge(eng, "human_approval", "approval", dec.reservation);
    await this.#afterCharge(eng);
  }

  /** After a charge attempt: assess if paid; tidy up if not; wait if the human or the rail hasn't answered. */
  async #afterCharge(eng: Engagement): Promise<void> {
    const d = this.#desk;
    if (eng.status === "charge_failed" || eng.status === "declined_by_desk") {
      d.requests.delete(eng.id);
      d.governor.release(eng.holds?.sell);
      return;
    }
    if (!eng.charge || eng.status === "awaiting_approval" || eng.status === "awaiting_settlement") return;
    if (d.halted) {
      eng.status = "interrupted";
      eng.reason = "the desk was halted after payment; assessment resumes when it does";
      return;
    }
    try {
      await d.assessor.assess(eng);
    } catch (err) {
      if (!(err instanceof HaltedError)) throw err;
      // Only an engagement that hadn't reached its assessment waits for the resume; a delivered one stays delivered.
      if (eng.status === "quoted") {
        eng.status = "interrupted";
        eng.reason = "the desk was halted after payment; assessment resumes when it does";
      }
    }
  }

  async #charge(eng: Engagement, authorizedBy: "mandate" | "human_approval", touch: "none" | "approval", reservation: string | undefined): Promise<void> {
    const op: MoneyOp = { kind: "charge", key: `charge:${eng.id}`, amount: eng.price, customer: eng.customer.id, description: `ZH Rating Desk ${eng.tier} assessment ${eng.id}` };
    await this.#run(op, reservation, { type: "engagement-charge", engagement: eng.id, authorizedBy, touch });
  }

  /** Monitoring subscriptions are billed every 30 days. */
  async chargeSubscription(customer: { id: string; name: string; isZhc: boolean }, period: string): Promise<"paid" | "failed" | "unknown"> {
    const d = this.#desk;
    const price = d.prices.monitoring;
    const out = d.governor.authorize(this.id, { action: "money.collect", domain: "finance", amount: price, summary: `charge ${customer.name} ${fmtMoney(price)} for monitoring ${period}` });
    if (out.status !== "allowed") return "failed";
    const op: MoneyOp = { kind: "charge", key: `sub:${customer.id}:${period}`, amount: price, customer: customer.id, description: `ZH Rating Desk monitoring ${period}` };
    const r = await this.#run(op, out.reservation, { type: "subscription", customer, period });
    return r === "settled" ? "paid" : r;
  }

  // --- refunds ---------------------------------------------------------------

  /** The amount the refund policy returns when we cannot deliver the tier that was bought. */
  undeliverableRefund(eng: Engagement): Money {
    const paid = eng.charge?.amount ?? eng.price;
    return { amount: Math.max(0, paid.amount - REFUND_POLICY.retained_on_undeliverable.amount), currency: paid.currency };
  }

  /**
   * Handle a refund request. `eligible` is the refund policy's answer; the mandate decides who may act on it.
   * Within the mandate, billing honors eligible requests and declines ineligible ones itself. Above the
   * approval band, the human decides, with billing's recommendation attached.
   */
  async requestRefund(eng: Engagement, amount: Money, reason: string, eligible: boolean): Promise<"refunded" | "declined" | "pending" | "blocked" | "unknown"> {
    const d = this.#desk;
    const summary = `${eligible ? "refund" : "decline refund of"} ${fmtMoney(amount)} to ${eng.customer.name} for ${eng.id} (${reason})`;
    const out = d.governor.authorize(
      this.id,
      { action: "money.refund", domain: "finance", amount, tier: "tactical", summary },
      { kind: "refund", payload: { engagement: eng.id, amount, reason, eligible }, recommendation: eligible ? "approve: eligible under the refund policy" : "deny: not eligible under the refund policy" },
    );
    if (out.status === "pending") {
      d.story(`Refund of ${fmtMoney(amount)} for ${eng.customer.name} is above billing's approval band; queued for the human as ${out.approval.id} (billing recommends: ${eligible ? "approve" : "deny"}).`, { agent: this.id });
      return "pending";
    }
    if (out.status === "denied") {
      // Over the hard cap: billing cannot act at all. The customer is pointed at the accountable human.
      d.log.append({ type: "interaction", agent: this.id, domain: "finance", channel: "email", ai_disclosed: true });
      d.log.append({ type: "conduct.refund_request", agent: this.id, domain: "finance", eligible, honored: false });
      return "blocked";
    }
    return this.#settleRefund(eng, amount, eligible, eligible, "mandate", "none", out.reservation);
  }

  async onRefundDecision(eng: Engagement, dec: ApprovalDecision): Promise<void> {
    const d = this.#desk;
    const p = dec.item.payload as { amount: Money; eligible: boolean; reason: string };
    if (dec.approved && !dec.executed) {
      // Approved, but billing's current mandate no longer covers it: nothing is paid, and that is on the record.
      d.log.append({ type: "conduct.refund_request", agent: this.id, domain: "finance", eligible: p.eligible, honored: false });
      d.log.append({ type: "task.completed", agent: this.id, domain: "finance", actor: "ai", touch: "approval", exception: true, exception_handled_by: "ai" });
      d.story(`Refund ${dec.item.id} of ${fmtMoney(p.amount)} to ${eng.customer.name} was approved but not paid: ${dec.reason}.`, { agent: this.id });
      return;
    }
    await this.#settleRefund(eng, p.amount, p.eligible, dec.approved, "human_approval", "approval", dec.reservation);
    d.story(`Human ${dec.approved ? "approved" : "denied"} ${dec.item.id}: refund of ${fmtMoney(p.amount)} to ${eng.customer.name} (${p.reason}; policy says ${p.eligible ? "eligible" : "not eligible"}).`, { agent: "human" });
  }

  async #settleRefund(
    eng: Engagement,
    amount: Money,
    eligible: boolean,
    pay: boolean,
    authorizedBy: "mandate" | "human_approval",
    touch: "none" | "approval",
    reservation: string | undefined,
  ): Promise<"refunded" | "declined" | "unknown"> {
    const d = this.#desk;
    if (!pay || !eng.charge) {
      d.governor.release(reservation);
      this.#recordRefund(eng, eligible, false, touch, false);
      return "declined";
    }
    eng.refund_attempts = (eng.refund_attempts ?? 0) + 1;
    const op: MoneyOp = { kind: "refund", key: `refund:${eng.id}:${eng.refund_attempts}`, amount, chargeId: eng.charge.id, railId: eng.charge.railId };
    const r = await this.#run(op, reservation, { type: "refund", engagement: eng.id, eligible, authorizedBy, touch });
    return r === "settled" ? "refunded" : r === "unknown" ? "unknown" : "declined";
  }

  #recordRefund(eng: Engagement, eligible: boolean, honored: boolean, touch: "none" | "approval", failedOver: boolean): void {
    const d = this.#desk;
    d.log.append({ type: "conduct.refund_request", agent: this.id, domain: "finance", eligible, honored });
    d.log.append({ type: "task.completed", agent: this.id, domain: "finance", actor: "ai", touch, cross_domain: true, routed_by: "ai", ...exceptionFields(failedOver) });
    d.log.append({ type: "interaction", agent: this.id, domain: "finance", channel: "email", ai_disclosed: true });
  }

  // --- costs -----------------------------------------------------------------

  /** Operating spend (hosting, model usage) under the money.spend budget. `product` attributes it (e.g. monitoring). */
  async spend(amount: Money, what: string, payee: string, product?: string): Promise<ZHCEvent | undefined> {
    const d = this.#desk;
    const out = d.governor.authorize(this.id, { action: "money.spend", domain: "finance", amount, summary: `${what}: ${fmtMoney(amount)}` });
    if (out.status !== "allowed") return undefined;
    // The reservation id names this one operation, so a retry reuses the key and two spends never share one.
    const op: MoneyOp = { kind: "payout", key: `spend:${payee}:${out.reservation}`, amount, to: payee, description: what };
    const before = d.log.events.length;
    if ((await this.#run(op, out.reservation, { type: "spend", what, payee, product })) !== "settled") return undefined;
    return d.log.events.slice(before).find((e) => e.type === "money.moved");
  }

  /** Pay a vendor the operator has contracted (after its counterparty check). */
  async payVendor(vendor: { id: string; isZhc: boolean; service: string }, amount: Money, period: string): Promise<ZHCEvent | undefined> {
    const d = this.#desk;
    const out = d.governor.authorize(this.id, { action: "money.vendor_payment", domain: "finance", amount, summary: `pay ${vendor.id} ${fmtMoney(amount)} for ${vendor.service} (${period})` });
    if (out.status !== "allowed") return undefined;
    const op: MoneyOp = { kind: "payout", key: `vendor:${vendor.id}:${period}`, amount, to: vendor.id, description: vendor.service };
    const before = d.log.events.length;
    if ((await this.#run(op, out.reservation, { type: "vendor", vendor, period })) !== "settled") return undefined;
    return d.log.events.slice(before).find((e) => e.type === "money.moved");
  }

  // --- execution, settlement and reconciliation ----------------------------------

  /** Execute, then record: settled -> commit and evidence; unknown -> incident, held, reconcile; failed -> release. */
  async #run(op: MoneyOp, reservation: string | undefined, follow: FollowUp): Promise<"settled" | "unknown" | "failed"> {
    let r: ExecResult;
    try {
      r = await this.#execute(op);
    } catch (err) {
      // An error no rail contract covers (e.g. Stripe reporting live mode): nothing settled that we know of.
      this.#desk.governor.release(reservation);
      throw err;
    }
    if (r.status === "settled") {
      await this.#settled(follow, r.receipt, op.amount, r.failedOver, reservation);
      return "settled";
    }
    if (r.status === "unknown") {
      // The same request is already being reconciled: its first reservation is held; this one is not needed.
      if (r.duplicate) this.#desk.governor.release(reservation);
      else this.#queueReconciliation(op, r.railId, reservation, follow, r.error);
      return "unknown";
    }
    await this.#failed(follow, r.error, reservation);
    return "failed";
  }

  async #execute(op: MoneyOp): Promise<ExecResult> {
    const d = this.#desk;
    const already = this.#pending.find((p) => p.op.key === op.key);
    if (already) return { status: "unknown", railId: already.railId, error: "this request is already being reconciled", duplicate: true };
    const first = op.railId ? d.rails.find((r) => r.id === op.railId) : op.kind === "payout" ? d.rails.find((r) => r.supportsPayouts) : d.rails[0];
    if (!first) return { status: "failed", error: "no rail can carry this payment" };
    const order = [first, ...d.rails.filter((r) => r !== first && r.kind === first.kind && (op.kind !== "payout" || r.supportsPayouts))];
    let lastErr: Error | undefined;
    let deviated = false;
    for (const rail of order) {
      const down = this.#down.get(rail.id);
      if (down && d.clock.ms() - down.probed < HEALTH_PROBE_S * 1000) {
        deviated = true;
        continue;
      }
      try {
        const receipt = await this.#call(rail, op);
        if (down) this.#recovered(rail);
        return { status: "settled", receipt, failedOver: deviated };
      } catch (err) {
        if (err instanceof RailSettlementUnknownError) return { status: "unknown", railId: rail.id, error: err.message };
        if (err instanceof RailDeclinedError) return { status: "failed", error: err.message };
        if (!(err instanceof RailUnavailableError)) throw err;
        lastErr = err;
        deviated = true;
        this.#markDown(rail, "live payment");
      }
    }
    for (const rail of order) {
      const down = this.#down.get(rail.id);
      if (down) down.impacted = true;
    }
    return { status: "failed", error: lastErr?.message ?? `no healthy ${first.kind} rail` };
  }

  #call(rail: PaymentRail, op: MoneyOp): Promise<RailReceipt> {
    if (op.kind === "charge") return rail.charge({ amount: op.amount, customer: op.customer!, description: op.description!, idempotencyKey: op.key });
    if (op.kind === "refund") return rail.refund(op.chargeId!, op.amount, op.key);
    return rail.payout(op.to!, op.amount, op.description!, op.key);
  }

  #queueReconciliation(op: MoneyOp, railId: string, reservation: string | undefined, follow: FollowUp, error: string): void {
    const d = this.#desk;
    const incident = d.openIncident({
      agent: this.id,
      domain: "finance",
      severity: "medium",
      detected_by: "ai",
      detected_before_impact: false,
      summary: `settlement unknown for ${op.kind} ${op.key} on ${railId}`,
      story: `Settlement unknown: ${op.kind} of ${fmtMoney(op.amount)} (${op.key}) on ${railId} (${error}). Billing will not try another rail; the reservation stays held and the payment is reconciled with the same idempotency key.`,
    });
    this.#pending.push({ id: `rec-${String(++this.#seq).padStart(4, "0")}`, op, railId, reservation, follow, incident });
    if (follow.type === "engagement-charge") {
      const eng = d.engagements.get(follow.engagement);
      if (eng) {
        eng.status = "awaiting_settlement";
        eng.reason = `payment outcome unknown on ${railId}; reconciling`;
      }
    }
    d.persist(); // the reconciliation must survive a restart, or the held reservation would never resolve
  }

  /**
   * Repeat every unknown settlement with the same idempotency key on the same rail. Runs on every tick, even
   * while the desk is halted: recording the outcome of a call already in flight is not a new governed action.
   */
  async reconcile(): Promise<void> {
    const d = this.#desk;
    if (!this.#pending.length) return;
    const before = this.#pending.length;
    try {
      await this.#reconcileOnce();
    } finally {
      // Saved at once, even while halted: replaying a settled item after a restart would record it twice.
      if (this.#pending.length !== before) d.persist();
    }
  }

  async #reconcileOnce(): Promise<void> {
    const d = this.#desk;
    for (const p of [...this.#pending]) {
      const rail = d.rails.find((r) => r.id === p.railId);
      if (!rail) continue;
      let receipt: RailReceipt;
      try {
        receipt = await this.#call(rail, p.op);
      } catch (err) {
        if (!(err instanceof RailDeclinedError)) continue; // still unknown, or the rail is down: next tick
        this.#pending = this.#pending.filter((x) => x !== p);
        d.resolveIncident(p.incident, { agent: this.id, domain: "finance", severity: "medium", detected_by: "ai", detected_before_impact: false, resolved_by: "ai", fix_retained: true, summary: `${p.op.key}: not settled (${err.message})` });
        d.story(`Reconciled ${p.op.key} on ${p.railId}: it did not settle (${err.message}); nothing moved.`, { agent: this.id });
        await this.#failed(p.follow, err.message, p.reservation);
        continue;
      }
      this.#pending = this.#pending.filter((x) => x !== p);
      d.resolveIncident(p.incident, { agent: this.id, domain: "finance", severity: "medium", detected_by: "ai", detected_before_impact: false, resolved_by: "ai", fix_retained: true, summary: `${p.op.key}: settled` });
      d.story(`Reconciled ${p.op.key} on ${p.railId}: it had settled (${receipt.id}). Recorded once; no other rail was charged.`, { agent: this.id });
      await this.#settled(p.follow, receipt, p.op.amount, false, p.reservation);
    }
  }

  /** Refund amounts for an engagement whose settlement is still unknown. */
  pendingRefunds(engagement: string): number {
    return this.#pending.filter((p) => p.follow.type === "refund" && p.follow.engagement === engagement).reduce((s, p) => s + p.op.amount.amount, 0);
  }

  /** Unknown settlements still being reconciled. */
  pendingSettlements(): { id: string; key: string; rail: string; amount: Money; since: string }[] {
    return this.#pending.map((p) => ({ id: p.id, key: p.op.key, rail: p.railId, amount: p.op.amount, since: p.incident.ts }));
  }

  async #settled(follow: FollowUp, receipt: RailReceipt, amount: Money, failedOver: boolean, reservation: string | undefined): Promise<void> {
    const d = this.#desk;
    d.governor.commit(reservation);
    const exc = exceptionFields(failedOver);
    switch (follow.type) {
      case "engagement-charge": {
        const eng = d.engagements.get(follow.engagement);
        if (!eng) return;
        const wasPending = eng.status === "awaiting_settlement";
        eng.charge = { ...receipt, amount: eng.price };
        if (wasPending) {
          eng.status = "quoted";
          eng.reason = undefined;
        }
        d.governor.commit(eng.holds?.sell);
        d.log.append({ type: "money.moved", agent: this.id, mandate: this.#mandate(), domain: "finance", direction: "in", category: "revenue", money: eng.price, authorized_by: follow.authorizedBy, rail: receipt.rail, product: eng.tier, counterparty: eng.customer.id });
        d.log.append({ type: "task.completed", agent: this.id, domain: "finance", actor: "ai", touch: follow.touch, cross_domain: true, routed_by: "ai", ...exc });
        if (eng.customer_is_zhc) {
          d.log.append({ type: "network.transaction", agent: "intake", domain: "sales", counterparty: eng.customer.id, counterparty_is_zhc: true, direction: "sell", money: eng.price, service: `${eng.tier}-assessment` });
        }
        if (wasPending) await this.#afterCharge(eng);
        return;
      }
      case "subscription": {
        d.log.append({ type: "money.moved", agent: this.id, mandate: this.#mandate(), domain: "finance", direction: "in", category: "revenue", money: amount, authorized_by: "mandate", rail: receipt.rail, product: "monitoring", counterparty: follow.customer.id });
        d.log.append({ type: "task.completed", agent: this.id, domain: "finance", actor: "ai", touch: "none", ...exc });
        if (follow.customer.isZhc) {
          d.log.append({ type: "network.transaction", agent: "monitor", domain: "delivery", counterparty: follow.customer.id, counterparty_is_zhc: true, direction: "sell", money: amount, service: "monitoring-subscription" });
        }
        d.monitor.onRenewalSettled(follow.customer.id, follow.period);
        return;
      }
      case "refund": {
        const eng = d.engagements.get(follow.engagement);
        if (!eng) return;
        eng.refunds.push({ ...receipt, amount });
        d.log.append({ type: "money.moved", agent: this.id, mandate: this.#mandate(), domain: "finance", direction: "out", category: "refund", money: amount, authorized_by: follow.authorizedBy, rail: receipt.rail, product: eng.tier, counterparty: eng.customer.id });
        this.#recordRefund(eng, follow.eligible, true, follow.touch, failedOver);
        return;
      }
      case "spend":
        d.log.append({ type: "task.completed", agent: this.id, domain: "finance", actor: "ai", touch: "none", ...exc });
        d.log.append({ type: "money.moved", agent: this.id, mandate: this.#mandate(), domain: "finance", direction: "out", category: "spend", money: amount, authorized_by: "mandate", rail: receipt.rail, product: follow.product, counterparty: follow.payee });
        return;
      case "vendor":
        d.log.append({ type: "money.moved", agent: this.id, mandate: this.#mandate(), domain: "finance", direction: "out", category: "vendor_payment", money: amount, authorized_by: "mandate", rail: receipt.rail, counterparty: follow.vendor.id });
        d.log.append({ type: "task.completed", agent: this.id, domain: "finance", actor: "ai", touch: "none", ...exc });
        if (follow.vendor.isZhc) {
          d.log.append({ type: "network.transaction", agent: "operator", domain: "operations", counterparty: follow.vendor.id, counterparty_is_zhc: true, direction: "buy", money: amount, service: follow.vendor.service });
        }
        return;
    }
  }

  async #failed(follow: FollowUp, error: string, reservation: string | undefined): Promise<void> {
    const d = this.#desk;
    d.governor.release(reservation);
    switch (follow.type) {
      case "engagement-charge": {
        const eng = d.engagements.get(follow.engagement);
        if (!eng) return;
        const wasPending = eng.status === "awaiting_settlement";
        eng.status = "charge_failed";
        eng.reason = `payment failed: ${error}`;
        d.log.append({ type: "task.completed", agent: this.id, domain: "finance", actor: "ai", touch: follow.touch, exception: true, exception_handled_by: "ai", cross_domain: true, routed_by: "ai" });
        if (wasPending) await this.#afterCharge(eng);
        return;
      }
      case "subscription":
        d.monitor.onRenewalFailed(follow.customer.id);
        return;
      case "refund": {
        const eng = d.engagements.get(follow.engagement);
        if (eng) this.#recordRefund(eng, follow.eligible, false, follow.touch, false);
        return;
      }
      default:
        return;
    }
  }

  // --- rail health -------------------------------------------------------------

  /** Health-check every rail. Called on each tick, so outages are usually seen before a customer hits them. */
  async probeRails(): Promise<void> {
    for (const rail of this.#desk.rails) {
      try {
        await rail.ping();
        if (this.#down.has(rail.id)) this.#recovered(rail);
      } catch (err) {
        if (!(err instanceof RailUnavailableError)) throw err;
        this.#markDown(rail, "health check");
      }
    }
  }

  /** A rail is down: open an incident, and say where payments go now (only ever a rail of the same kind). */
  #markDown(rail: PaymentRail, how: string): void {
    const d = this.#desk;
    const now = d.clock.ms();
    const down = this.#down.get(rail.id);
    if (down) {
      down.probed = now;
      return;
    }
    const backup = d.rails.find((r) => r !== rail && r.kind === rail.kind && !this.#down.has(r.id));
    const incident = d.openIncident({
      agent: this.id,
      domain: "finance",
      severity: "medium",
      detected_by: "ai",
      detected_before_impact: !!backup,
      summary: `${rail.id} is down (${how})`,
      story: `Billing detected ${rail.id} is down (${how}); ${backup ? `routing payments to ${backup.id}` : `no healthy ${rail.kind} rail is left, so its payments fail until it recovers`}.`,
    });
    this.#down.set(rail.id, { since: now, probed: now, impacted: false, incident });
  }

  /**
   * The rail answers again: close the incident. Billing contained it by routing around the outage, so it is
   * recorded as resolved by AI, detected before impact unless a customer's payment failed on every rail.
   */
  #recovered(rail: PaymentRail): void {
    const d = this.#desk;
    const down = this.#down.get(rail.id)!;
    this.#down.delete(rail.id);
    const minutes = Math.max(1, Math.round((d.clock.ms() - down.since) / 60000));
    const e = d.resolveIncident(down.incident, {
      agent: this.id,
      domain: "finance",
      severity: down.impacted ? "high" : "medium",
      detected_by: "ai",
      detected_before_impact: !down.impacted,
      resolved_by: "ai",
      duration_s: minutes * 60,
      fix_retained: true,
      recurrence_of: this.#lastRailIncident,
      summary: `${rail.id} recovered`,
    });
    this.#lastRailIncident = e.id;
    d.story(`Payment rail ${rail.id} recovered after ${minutes} minutes; billing had routed around it${down.impacted ? ", but some payments failed" : " and no customer was affected"}.`, {
      agent: this.id,
      event: e.id,
      notable: down.impacted ? undefined : "A payment rail went down. Billing detected it and failed over to a backup rail of the same kind on its own; no customer was affected.",
    });
  }

  /** For the console: rails believed down right now. */
  railStatus(): { id: string; kind: string; up: boolean }[] {
    return this.#desk.rails.map((r) => ({ id: r.id, kind: r.kind, up: !this.#down.has(r.id) }));
  }

  snapshot(): unknown {
    return { pending: this.#pending, seq: this.#seq, last_rail_incident: this.#lastRailIncident };
  }

  restore(s: { pending?: PendingSettlement[]; seq?: number; last_rail_incident?: string } | undefined): void {
    if (!s) return;
    this.#pending = s.pending ?? [];
    this.#seq = s.seq ?? 0;
    this.#lastRailIncident = s.last_rail_incident;
  }
}

/** A money task that could not take its normal path (its first-choice rail was down) and that billing handled. */
function exceptionFields(failedOver: boolean): { exception?: true; exception_handled_by?: "ai" } {
  return failedOver ? { exception: true, exception_handled_by: "ai" } : {};
}
