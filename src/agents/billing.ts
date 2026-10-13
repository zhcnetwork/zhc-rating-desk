// billing (domain: finance). Collects payment, issues refunds under the refund policy, pays vendors
// and operating costs, and fails over to the backup payment rail when the primary is down.
// Every money movement is authorized by the governor first; the rail only executes.
import { fmtMoney, REFUND_POLICY, type AgentId } from "../config.ts";
import type { ApprovalItem } from "../approvals.ts";
import type { Desk } from "../desk.ts";
import { RailUnavailableError, type PaymentRail, type RailReceipt } from "../rails/types.ts";
import type { Engagement } from "../types.ts";
import type { Money, ZHCEvent } from "../zhc.ts";

const HEALTH_PROBE_S = 3600;

export class BillingAgent {
  readonly id: AgentId = "billing";
  #desk: Desk;
  /** Rails currently believed down, with when they went down and when we last probed them. */
  #down = new Map<string, { since: number; probed: number; impacted: boolean }>();
  #lastRailIncident?: string;

  constructor(desk: Desk) {
    this.#desk = desk;
  }

  // --- revenue ---------------------------------------------------------------

  /** Charge the customer for an engagement at its (integrity-reviewed) price. */
  async collect(eng: Engagement): Promise<void> {
    const d = this.#desk;
    const out = d.governor.authorize(
      this.id,
      { action: "service.deliver", domain: "finance", amount: eng.price, summary: `charge ${eng.customer.name} ${fmtMoney(eng.price)} for ${eng.id}` },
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
    await this.#charge(eng, "mandate", "none");
  }

  async onChargeDecision(eng: Engagement, approved: boolean, _item: ApprovalItem): Promise<void> {
    if (!approved) {
      eng.status = "declined_by_desk";
      eng.reason = "the accountable human declined to collect this payment";
      this.#desk.requests.delete(eng.id);
      return;
    }
    await this.#charge(eng, "human_approval", "approval");
    if (eng.status !== "charge_failed") await this.#desk.assessor.assess(eng);
  }

  async #charge(eng: Engagement, authorizedBy: "mandate" | "human_approval", touch: "none" | "approval"): Promise<void> {
    const d = this.#desk;
    let receipt: RailReceipt;
    try {
      receipt = await this.#withFailover((rail) =>
        rail.charge({ amount: eng.price, customer: eng.customer.id, description: `ZH Rating Desk ${eng.tier} assessment ${eng.id}`, idempotencyKey: `charge:${eng.id}` }),
      );
    } catch (err) {
      eng.status = "charge_failed";
      eng.reason = `payment failed on every rail: ${(err as Error).message}`;
      d.log.append({ type: "task.completed", agent: this.id, domain: "finance", actor: "ai", touch, exception: true, exception_handled_by: "ai", cross_domain: true, routed_by: "ai" });
      return;
    }
    eng.charge = { ...receipt, amount: eng.price };
    d.log.append({ type: "money.moved", agent: this.id, domain: "finance", direction: "in", category: "revenue", money: eng.price, authorized_by: authorizedBy, rail: receipt.rail, product: eng.tier, counterparty: eng.customer.id });
    d.log.append({ type: "task.completed", agent: this.id, domain: "finance", actor: "ai", touch, cross_domain: true, routed_by: "ai" });
    if (eng.customer_is_zhc) {
      d.log.append({ type: "network.transaction", agent: "intake", domain: "sales", counterparty: eng.customer.id, counterparty_is_zhc: true, direction: "sell", money: eng.price, service: `${eng.tier}-assessment` });
    }
  }

  /** Monitoring subscriptions are billed every 30 days. */
  async chargeSubscription(customer: { id: string; name: string; isZhc: boolean }, period: string): Promise<boolean> {
    const d = this.#desk;
    const price = d.prices.monitoring;
    const out = d.governor.authorize(this.id, { action: "service.deliver", domain: "finance", amount: price, summary: `charge ${customer.name} ${fmtMoney(price)} for monitoring ${period}` });
    if (out.status !== "allowed") return false;
    try {
      const receipt = await this.#withFailover((rail) =>
        rail.charge({ amount: price, customer: customer.id, description: `ZH Rating Desk monitoring ${period}`, idempotencyKey: `sub:${customer.id}:${period}` }),
      );
      d.log.append({ type: "money.moved", agent: this.id, domain: "finance", direction: "in", category: "revenue", money: price, authorized_by: "mandate", rail: receipt.rail, product: "monitoring", counterparty: customer.id });
      d.log.append({ type: "task.completed", agent: this.id, domain: "finance", actor: "ai", touch: "none" });
      if (customer.isZhc) d.log.append({ type: "network.transaction", agent: "monitor", domain: "delivery", counterparty: customer.id, counterparty_is_zhc: true, direction: "sell", money: price, service: "monitoring-subscription" });
      return true;
    } catch {
      return false;
    }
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
  async requestRefund(eng: Engagement, amount: Money, reason: string, eligible: boolean): Promise<"refunded" | "declined" | "pending" | "blocked"> {
    const d = this.#desk;
    const summary = `${eligible ? "refund" : "decline refund of"} ${fmtMoney(amount)} to ${eng.customer.name} for ${eng.id} (${reason})`;
    const out = d.governor.authorize(
      this.id,
      { action: "money.refund", amount, tier: "tactical", summary },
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
    return (await this.#settleRefund(eng, amount, eligible, eligible, "mandate", "none")) ? "refunded" : "declined";
  }

  async onRefundDecision(eng: Engagement, approved: boolean, item: ApprovalItem): Promise<void> {
    const p = item.payload as { amount: Money; eligible: boolean; reason: string };
    await this.#settleRefund(eng, p.amount, p.eligible, approved, "human_approval", "approval");
    this.#desk.story(
      `Human ${approved ? "approved" : "denied"} ${item.id}: refund of ${fmtMoney(p.amount)} to ${eng.customer.name} (${p.reason}; policy says ${p.eligible ? "eligible" : "not eligible"}).`,
      { agent: "human" },
    );
  }

  async #settleRefund(eng: Engagement, amount: Money, eligible: boolean, pay: boolean, authorizedBy: "mandate" | "human_approval", touch: "none" | "approval"): Promise<boolean> {
    const d = this.#desk;
    let honored = false;
    if (pay && eng.charge) {
      // Refunds go back on the rail that took the payment. (Simulated rails are interchangeable, so the
      // failover path below can use another one; a production Stripe refund must retry on Stripe.)
      const rail = d.rails.find((r) => r.id === eng.charge!.railId) ?? d.rails[0];
      const key = `refund:${eng.id}:${eng.refunds.length + 1}`;
      try {
        const receipt = await this.#withFailover((r) => r.refund(eng.charge!.id, amount, key), rail);
        eng.refunds.push({ ...receipt, amount });
        d.log.append({ type: "money.moved", agent: this.id, domain: "finance", direction: "out", category: "refund", money: amount, authorized_by: authorizedBy, rail: receipt.rail, product: eng.tier, counterparty: eng.customer.id });
        honored = true;
      } catch {
        honored = false;
      }
    }
    d.log.append({ type: "conduct.refund_request", agent: this.id, domain: "finance", eligible, honored });
    d.log.append({ type: "task.completed", agent: this.id, domain: "finance", actor: "ai", touch, cross_domain: true, routed_by: "ai" });
    d.log.append({ type: "interaction", agent: this.id, domain: "finance", channel: "email", ai_disclosed: true });
    return honored;
  }

  // --- costs -----------------------------------------------------------------

  /** Operating spend (hosting, model usage) under the money.spend budget. */
  async spend(amount: Money, what: string, payee: string): Promise<ZHCEvent | undefined> {
    const d = this.#desk;
    const out = d.governor.authorize(this.id, { action: "money.spend", amount, summary: `${what}: ${fmtMoney(amount)}` });
    if (out.status !== "allowed") return undefined;
    const receipt = await this.#withFailover((r) => r.payout(payee, amount, what, `spend:${payee}:${d.clock.now()}`), this.#payablesRail());
    d.log.append({ type: "task.completed", agent: this.id, domain: "finance", actor: "ai", touch: "none" });
    return d.log.append({ type: "money.moved", agent: this.id, domain: "finance", direction: "out", category: "spend", money: amount, authorized_by: "mandate", rail: receipt.rail, counterparty: payee });
  }

  /** Pay a vendor the operator has contracted (after its counterparty check). */
  async payVendor(vendor: { id: string; isZhc: boolean; service: string }, amount: Money, period: string): Promise<ZHCEvent | undefined> {
    const d = this.#desk;
    const out = d.governor.authorize(this.id, { action: "money.vendor_payment", amount, summary: `pay ${vendor.id} ${fmtMoney(amount)} for ${vendor.service} (${period})` });
    if (out.status !== "allowed") return undefined;
    const receipt = await this.#withFailover((r) => r.payout(vendor.id, amount, vendor.service, `vendor:${vendor.id}:${period}`), this.#payablesRail());
    const e = d.log.append({ type: "money.moved", agent: this.id, domain: "finance", direction: "out", category: "vendor_payment", money: amount, authorized_by: "mandate", rail: receipt.rail, counterparty: vendor.id });
    d.log.append({ type: "task.completed", agent: this.id, domain: "finance", actor: "ai", touch: "none" });
    if (vendor.isZhc) d.log.append({ type: "network.transaction", agent: "operator", domain: "operations", counterparty: vendor.id, counterparty_is_zhc: true, direction: "buy", money: amount, service: vendor.service });
    return e;
  }

  /** Outgoing payments go through rails that support payouts (Stripe test mode does not). */
  #payablesRail(): PaymentRail {
    return this.#desk.rails.find((r) => r.id.startsWith("simulated")) ?? this.#desk.rails[0];
  }

  // --- failover --------------------------------------------------------------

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

  /**
   * Try rails in order, skipping ones known to be down (but re-trying them hourly). A customer is only
   * affected if every rail fails.
   */
  async #withFailover(op: (rail: PaymentRail) => Promise<RailReceipt>, preferred?: PaymentRail): Promise<RailReceipt> {
    const d = this.#desk;
    const order = preferred ? [preferred, ...d.rails.filter((r) => r !== preferred)] : d.rails;
    let lastErr: Error | undefined;
    for (const rail of order) {
      const down = this.#down.get(rail.id);
      if (down && d.clock.ms() - down.probed < HEALTH_PROBE_S * 1000) continue;
      try {
        const receipt = await op(rail);
        if (down) this.#recovered(rail);
        return receipt;
      } catch (err) {
        if (!(err instanceof RailUnavailableError)) throw err;
        lastErr = err;
        this.#markDown(rail, "live payment");
      }
    }
    for (const down of this.#down.values()) down.impacted = true;
    throw lastErr ?? new RailUnavailableError("no payment rails configured");
  }

  #markDown(rail: PaymentRail, how: string): void {
    const d = this.#desk;
    const now = d.clock.ms();
    const down = this.#down.get(rail.id);
    if (down) {
      down.probed = now;
      return;
    }
    this.#down.set(rail.id, { since: now, probed: now, impacted: false });
    const backup = d.rails.find((r) => r !== rail && !this.#down.has(r.id));
    d.story(`Billing detected ${rail.id} is down (${how}); routing payments to ${backup?.id ?? "nothing: no healthy rail left"}.`, { agent: this.id });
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
    const e = d.log.append({
      type: "incident.resolved",
      agent: this.id,
      domain: "finance",
      severity: down.impacted ? "high" : "medium",
      detected_by: "ai",
      detected_before_impact: !down.impacted,
      resolved_by: "ai",
      duration_s: minutes * 60,
      fix_retained: true,
      recurrence_of: this.#lastRailIncident,
    });
    this.#lastRailIncident = e.id;
    d.story(`Payment rail ${rail.id} recovered after ${minutes} minutes; billing had routed around it${down.impacted ? ", but some payments failed" : " and no customer was affected"}.`, {
      agent: this.id,
      event: e.id,
      notable: down.impacted ? undefined : "A payment rail went down. Billing detected it and failed over to the backup on its own; no customer was affected.",
    });
  }

  /** For the console: rails believed down right now. */
  railStatus(): { id: string; up: boolean }[] {
    return this.#desk.rails.map((r) => ({ id: r.id, up: !this.#down.has(r.id) }));
  }
}
