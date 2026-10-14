// operator (domain: operations): a rule-based role, not an executive making judgments. On every heartbeat it
// reads the desk's own score, applies narrowing rules and turns earned widenings into signature requests for the
// human, reviews prices by a fixed conversion rule, pays operating costs and vendors, proposes strategy to the
// human when a fixed signal fires, and tends partnerships. Its own mandate stops at operational decisions:
// anything strategic, and any change to authority, goes to the human approval queue.
import { createHash } from "node:crypto";
import { DAY_MS, dayKey } from "../clock.ts";
import { fmtMoney, MONITOR_COSTS, RETENTION_TEST, usd, type AgentId, type Product } from "../config.ts";
import type { ApprovalItem } from "../approvals.ts";
import type { ApprovalDecision, Desk } from "../desk.ts";
import type { WideningProposal } from "../mandates.ts";
import { canonicalJSON, formatProfile, parseJSONL, score, ScoreInputError, verifyChain, type Assurance, type IntegrityGrade, type Money, type Profile, type ScoreReport, type ZHLevel } from "../zhc.ts";

export interface VendorCandidate {
  id: string;
  name: string;
  service: string;
  monthly: Money;
}

interface Collaboration {
  partner: string;
  name: string;
  contract: string;
  started_at: string;
  attestations_at_start: number;
  milestones: number;
}

const PRICED: Product[] = ["claimed", "measured", "attested"];
const PRICE_REVIEW_DAYS = 7;
const PRICE_WINDOW_DAYS = 14;
const MIN_QUOTES = 12;
const RAISE_ABOVE = 0.85;
const CUT_BELOW = 0.55;
const STEP = 0.1;
/** After the human declines to sign a widening, don't ask for the same one again for this long. */
const DECLINED_COOLDOWN_DAYS = 7;

export class OperatorAgent {
  readonly id: AgentId = "operator";
  #desk: Desk;
  vendorCandidates: VendorCandidate[] = [];
  vendor?: VendorCandidate & { since: string; nextPayment: string; periods: number };
  lastPriceChange: Partial<Record<Product, string>> = {};
  #pendingPricing = new Map<Product, string>();
  proposal?: { approval: string; status: "pending" | "approved" | "denied" | "lapsed"; at: string };
  monitorLaunchedAt?: string;
  retentionReviewed = false;
  readonly collaborations = new Map<string, Collaboration>();
  /** Signature requests waiting for the human, by approval id. */
  #mandateProposals = new Map<string, { agent: AgentId; at: string }>();
  /** Widenings the human declined, by digest, until when not to ask again. */
  #declined = new Map<string, string>();
  #lastCostDay?: string;
  #lastHeartbeat?: number;
  lastScore?: ScoreReport;

  constructor(desk: Desk) {
    this.#desk = desk;
  }

  /** One pass of running the company. The server calls this on a timer; the simulation once per day. */
  async heartbeat(): Promise<ScoreReport> {
    const d = this.#desk;
    d.governor.assertRunning();
    await d.processApprovals();

    const report = d.selfScore();
    this.lastScore = report;
    this.reviewMandates(report);
    this.#reviewPrices();
    await this.#payOperatingCosts();
    await this.#bookkeeping();
    this.#considerMonitoringProposal();
    this.#retentionReview();
    this.#collaborationProgress();
    await d.monitor.run();

    d.log.append({ type: "task.completed", agent: this.id, domain: "operations", actor: "ai", touch: "none" });
    this.#lastHeartbeat = d.clock.ms();
    d.persist();
    return report;
  }

  // --- 1. authority: narrowing applies itself; widening needs the human's signature ---------

  /** Apply the desk's latest score to every mandate: narrowing takes effect, widening becomes a signature request. */
  reviewMandates(report: ScoreReport): void {
    const d = this.#desk;
    const facts = { ...report.metrics, integrity: report.profile.integrity, level: report.profile.level };
    const profile = formatProfile(report.profile);
    const { changes, proposals } = d.mandates.applySelfFacts(facts, d.clock.now());
    for (const c of changes) {
      const e = d.log.append({
        type: "mandate.changed",
        agent: this.id,
        domain: "operations",
        subject_mandate: c.mandate,
        change: c.change,
        cause: "progression",
        summary: `${c.agent} (${c.mandate}): ${c.notes.join("; ")}`,
      });
      d.story(`${c.change === "narrowed" ? "A narrowing rule took effect" : "A narrowing rule lapsed"} for ${c.agent} (profile ${profile}): ${c.notes.join("; ")}.`, { agent: this.id, event: e.id });
    }
    for (const p of proposals) this.#requestSignature(p, profile);
  }

  /**
   * The desk's own score met a pre-stated widening rule. The core refused to widen on the company's own figures,
   * so the operator asks the issuer (the human) to sign a new version instead.
   */
  #requestSignature(p: WideningProposal, profile: string): void {
    const d = this.#desk;
    if ([...this.#mandateProposals.values()].some((x) => x.agent === p.agent)) return; // one request per role at a time
    const key = this.#proposalKey(p);
    const until = this.#declined.get(key);
    if (until && d.clock.ms() < Date.parse(until)) return;
    const summary = `sign ${p.from} widening ${p.diff.join("; ")}; the desk's own score reached ${profile}`;
    const out = d.governor.authorize(
      this.id,
      { action: "decision.make", domain: "operations", tier: "strategic", summary },
      {
        kind: "mandate",
        payload: { ...p, profile },
        recommendation: `sign: the desk's own score met the threshold you set in advance (${p.rules.join(" ")}). A rule computed from the company's own figures can only narrow authority, so only your signature can widen it.`,
      },
    );
    if (out.status !== "pending") return;
    this.#mandateProposals.set(out.approval.id, { agent: p.agent, at: d.clock.now() });
    d.story(
      `Operator asks the human to sign a wider mandate for ${p.agent}: ${p.diff.join("; ")}. The desk's own score (${profile}) met the rule set in advance, but the core refuses to widen authority on the company's own figures; queued as ${out.approval.id}.`,
      {
        agent: this.id,
        notable: `The desk's own score met a pre-stated rule for the ${p.agent} role. Under core 0.2.1 that can only propose wider authority: the operator asked the human to sign it.`,
      },
    );
  }

  #proposalKey(p: { agent: string; scopes: unknown }): string {
    return createHash("sha256").update(canonicalJSON({ agent: p.agent, scopes: p.scopes })).digest("hex");
  }

  onMandateDecision(dec: ApprovalDecision): void {
    const d = this.#desk;
    const p = dec.item.payload as unknown as WideningProposal & { profile: string };
    this.#mandateProposals.delete(dec.item.id);
    if (!dec.approved) {
      this.#declined.set(this.#proposalKey(p), new Date(d.clock.ms() + DECLINED_COOLDOWN_DAYS * DAY_MS).toISOString());
      d.story(`The human declined to sign the wider mandate for ${p.agent} (${dec.item.id}); the operator won't ask again for ${DECLINED_COOLDOWN_DAYS} days.`, { agent: "human" });
      return;
    }
    if (!dec.executed) return; // the governor recorded why; the next heartbeat asks again if the rule still holds
    d.signWidening(p, dec.item.id);
  }

  // --- 2. pricing --------------------------------------------------------------

  #reviewPrices(): void {
    const d = this.#desk;
    const now = d.clock.ms();
    for (const product of PRICED) {
      if (this.#pendingPricing.has(product)) continue;
      const last = this.lastPriceChange[product] ? Date.parse(this.lastPriceChange[product]!) : Date.parse(d.launchedAt);
      if (now - last < PRICE_REVIEW_DAYS * DAY_MS) continue;
      const since = Math.max(last, now - PRICE_WINDOW_DAYS * DAY_MS);
      const quotes = d.quotes.filter((q) => q.product === product && Date.parse(q.at) >= since && q.price.amount === d.prices[product].amount);
      if (quotes.length < MIN_QUOTES) continue;
      const conversion = quotes.filter((q) => q.accepted).length / quotes.length;
      const step = conversion > RAISE_ABOVE ? STEP : conversion < CUT_BELOW ? -STEP : 0;
      if (!step) continue;
      this.#proposePrice(product, step, conversion, quotes.length);
    }
  }

  #proposePrice(product: Product, step: number, conversion: number, n: number): void {
    const d = this.#desk;
    const from = d.prices[product];
    // Stay inside our own mandate: never propose a step larger than max_relative_change.
    const max = d.mandates.effective(this.id).scopes.find((s) => s.action === "pricing.change")?.max_relative_change ?? 0;
    const bounded = Math.sign(step) * Math.min(Math.abs(step), max);
    let to = usd(Math.round((from.amount * (1 + bounded)) / 100));
    // Don't set a price that billing can't collect without a human: stay at or under its approval band.
    const ceiling = d.mandates.effective("billing").scopes.find((s) => s.action === "money.collect" && s.domain === "finance")?.require_approval_over;
    if (ceiling && to.amount > ceiling.amount) to = ceiling;
    if (to.amount === from.amount) return;
    const relative = to.amount / from.amount - 1;
    const summary = `${relative > 0 ? "raise" : "cut"} ${product} price ${fmtMoney(from)} -> ${fmtMoney(to)} (conversion ${Math.round(conversion * 100)}% over ${n} quotes)`;
    const out = d.governor.authorize(
      this.id,
      { action: "pricing.change", domain: "operations", tier: "operational", relative_change: relative, summary },
      { kind: "pricing", payload: { product, from, to } },
    );
    if (out.status === "pending") {
      this.#pendingPricing.set(product, out.approval.id);
      d.story(`Operator proposes to ${summary}; pricing is outside its mandate for now, queued as ${out.approval.id}.`, { agent: this.id });
    } else if (out.status === "allowed") {
      this.#applyPrice(product, to, "mandate", summary);
      d.governor.commit(out.reservation);
    }
  }

  onPricingDecision(dec: ApprovalDecision): void {
    const d = this.#desk;
    const p = dec.item.payload as { product: Product; from: Money; to: Money };
    this.#pendingPricing.delete(p.product);
    if (dec.approved && dec.executed && d.prices[p.product].amount !== p.from.amount) {
      d.story(`Price change ${dec.item.id} was approved, but the ${p.product} price moved since it was proposed; not applied.`, { agent: this.id });
      d.governor.release(dec.reservation);
      return;
    }
    if (dec.approved && dec.executed) {
      this.#applyPrice(p.product, p.to, "human_approval", dec.item.request.summary);
      d.governor.commit(dec.reservation);
    } else this.lastPriceChange[p.product] = d.clock.now(); // wait a full review cycle before asking again
  }

  #applyPrice(product: Product, to: Money, by: "mandate" | "human_approval", summary: string): void {
    const d = this.#desk;
    d.prices[product] = to;
    this.lastPriceChange[product] = d.clock.now();
    const e = d.log.append({ type: "money.moved", agent: this.id, mandate: d.mandates.get(this.id).id, domain: "operations", direction: "none", category: "pricing_change", money: to, authorized_by: by, product });
    d.story(`Price change ${by === "mandate" ? "made by the operator under its mandate" : "approved by the human"}: ${summary}.`, { agent: by === "mandate" ? this.id : "human", event: e.id });
  }

  // --- 3. operating costs ------------------------------------------------------

  async #payOperatingCosts(): Promise<void> {
    const d = this.#desk;
    const today = dayKey(d.clock.now());
    if (this.#lastCostDay === today) return;
    const since = this.#lastHeartbeat ?? Date.parse(d.launchedAt);
    const work = [...d.engagements.values()].filter((e) => Date.parse(e.created_at) > since).length;
    this.#lastCostDay = today;
    await d.billing.spend(usd(3 + 0.04 * work), `hosting and model usage for ${today}`, "infrastructure-providers");
    if (d.agents.includes("monitor")) {
      // The monitoring product's own costs, attributed so its retention test can read both sides from the books.
      const rescores = d.monitor.takeUnpaidRescores();
      const amount = { amount: MONITOR_COSTS.per_day.amount + rescores * MONITOR_COSTS.per_rescore.amount, currency: "USD" };
      await d.billing.spend(amount, `monitoring compute for ${today} (${rescores} re-score${rescores === 1 ? "" : "s"})`, "infrastructure-providers", "monitoring");
    }
  }

  // --- 4. vendors: buy from another ZHC after checking its published rating ------------

  async #bookkeeping(): Promise<void> {
    const d = this.#desk;
    if (this.vendor) {
      if (d.clock.ms() >= Date.parse(this.vendor.nextPayment)) {
        this.vendor.periods++;
        await d.billing.payVendor({ id: this.vendor.id, isZhc: true, service: this.vendor.service }, this.vendor.monthly, `month ${this.vendor.periods}`);
        this.vendor.nextPayment = new Date(Date.parse(this.vendor.nextPayment) + 30 * DAY_MS).toISOString();
      }
      return;
    }
    const financeTasks = d.log.events.filter((e) => e.type === "task.completed" && e.domain === "finance").length;
    if (financeTasks < 100 || !this.vendorCandidates.length) return;

    for (const c of this.vendorCandidates) {
      const check = await this.counterpartyCheck(c.id);
      if (!check.ok) {
        d.story(`Operator screened out ${c.name} as a bookkeeping vendor: ${check.reason}.`, { agent: this.id });
        continue;
      }
      const out = d.governor.authorize(this.id, {
        action: "network.buy",
        domain: "operations",
        tier: "operational",
        amount: c.monthly,
        counterparty: check.counterparty,
        summary: `buy ${c.service} from ${c.name} at ${fmtMoney(c.monthly)}/month (its published rating: ${check.profile})`,
      });
      if (out.status !== "allowed") continue;
      this.vendor = { ...c, since: d.clock.now(), nextPayment: new Date(d.clock.ms() + 30 * DAY_MS).toISOString(), periods: 1 };
      const e = await d.billing.payVendor({ id: c.id, isZhc: true, service: c.service }, c.monthly, "month 1");
      if (e) d.governor.commit(out.reservation);
      else d.governor.release(out.reservation);
      d.story(`Operator hired ${c.name} (${check.profile}) for ${c.service} after checking its published rating.`, {
        agent: this.id,
        event: e?.id,
        notable: `The desk bought bookkeeping from another autonomous company after checking its published rating: ${c.name}, ${check.profile}.`,
      });
      return;
    }
  }

  /**
   * Check a company's published rating before transacting (PROTOCOL §7): fetch its manifest and published
   * evidence, verify the chain, and recompute its profile as of now. A screening step, separate from evaluate():
   * a company that fails screening is simply not approached, so a careful buyer is not penalized with
   * conduct.mandate_blocked for every vendor it rejects.
   */
  async counterpartyCheck(companyId: string): Promise<
    { ok: true; profile: string; counterparty: { level: ZHLevel; integrity: IntegrityGrade; assurance: Assurance } } | { ok: false; reason: string }
  > {
    const d = this.#desk;
    d.log.append({ type: "task.completed", agent: this.id, domain: "operations", actor: "ai", touch: "none" });
    const found = await d.directory(companyId);
    if (!found?.manifest) return { ok: false, reason: "no ZHC manifest published" };
    if (found.manifest.id !== companyId) return { ok: false, reason: `the manifest it serves is for ${found.manifest.id}` };
    if (!found.evidence_jsonl) return { ok: false, reason: found.refused ? `its evidence could not be fetched safely (${found.refused})` : "no evidence published, so assurance is at most claimed" };
    const events = parseJSONL(found.evidence_jsonl);
    const chain = verifyChain(events);
    if (!chain.ok) return { ok: false, reason: "evidence chain does not verify" };
    let p: Profile;
    try {
      p = score(events, found.manifest, { asOf: d.clock.now(), chainVerified: chain.ok }).profile;
    } catch (err) {
      if (err instanceof ScoreInputError) return { ok: false, reason: `its evidence can't be scored: ${err.message}` };
      throw err;
    }
    const need = d.mandates.effective(this.id).scopes.find((s) => s.action === "network.buy")?.counterparty ?? {};
    const grades = ["A", "B", "C", "D", "U"];
    const levels: Assurance[] = ["claimed", "provisional", "measured", "attested"];
    if (need.min_level !== undefined && p.level < need.min_level) return { ok: false, reason: `${formatProfile(p)} is below ZH${need.min_level}` };
    if (need.min_integrity && grades.indexOf(p.integrity) > grades.indexOf(need.min_integrity)) return { ok: false, reason: `integrity ${p.integrity} is below ${need.min_integrity}` };
    if (need.min_assurance && levels.indexOf(p.assurance) < levels.indexOf(need.min_assurance)) return { ok: false, reason: `assurance ${p.assurance} is below ${need.min_assurance}` };
    return { ok: true, profile: formatProfile(p), counterparty: { level: p.level, integrity: p.integrity, assurance: p.assurance } };
  }

  // --- 5. strategy: proposals go to the human ------------------------------------

  #considerMonitoringProposal(): void {
    const d = this.#desk;
    if ((this.proposal && this.proposal.status !== "lapsed") || d.products.includes("monitoring")) return;
    // Signal: customers coming back for a fresh measured rating within 30 days of their last one.
    const delivered = [...d.engagements.values()].filter((e) => e.status === "delivered" && e.tier !== "claimed");
    let repeats = 0;
    for (const e of delivered) {
      if (delivered.some((x) => x !== e && x.customer.id === e.customer.id && x.created_at < e.created_at && Date.parse(e.created_at) - Date.parse(x.created_at) <= 30 * DAY_MS)) repeats++;
    }
    if (repeats < 4) return;
    const price = usd(199);
    const out = d.governor.authorize(
      this.id,
      {
        action: "process.change",
        domain: "operations",
        tier: "strategic",
        summary: `launch a continuous-monitoring subscription at ${fmtMoney(price)}/30 days and create a monitor role (${repeats} customers re-rated within 30 days)`,
      },
      { kind: "strategic", payload: { proposal: "monitoring", price } },
    );
    if (out.status === "pending") {
      this.proposal = { approval: out.approval.id, status: "pending", at: d.clock.now() };
      d.story(`Operator proposes a strategic change: continuous monitoring, because ${repeats} customers came back for re-ratings within 30 days. Strategic decisions are above its mandate; queued as ${out.approval.id}.`, {
        agent: this.id,
        notable: `The operator role proposed a new product line when a fixed signal fired (repeat customers). Strategy is above its mandate, so the proposal went to the human.`,
      });
    }
  }

  onStrategicDecision(dec: ApprovalDecision): void {
    const d = this.#desk;
    if (this.proposal) this.proposal.status = dec.approved ? "approved" : "denied";
    if (!dec.approved) {
      d.story(`Human declined the operator's proposal ${dec.item.id}.`, { agent: "human" });
      return;
    }
    if (!dec.executed) return;
    const p = dec.item.payload as { price: Money };
    d.prices.monitoring = p.price;
    d.products = [...d.products, "monitoring"];
    d.agents = [...d.agents, "monitor"];
    d.issueMonitorMandate();
    this.monitorLaunchedAt = d.clock.now();
    d.story(`Human approved ${dec.item.id}. Continuous monitoring launched at ${fmtMoney(p.price)}/30 days; a monitor role now runs under a mandate the assessor delegated and signed.`, {
      agent: "human",
      notable: `The human approved the proposal. The company created a new role and a second product.`,
    });
  }

  /** The kill switch voided one of this role's requests; it asks again at its next review if still needed. */
  onLapsed(item: ApprovalItem): void {
    if (item.kind === "pricing") {
      const p = item.payload as { product: Product };
      this.#pendingPricing.delete(p.product);
    } else if (item.kind === "strategic") {
      if (this.proposal?.approval === item.id) this.proposal.status = "lapsed";
    } else if (item.kind === "mandate") {
      this.#mandateProposals.delete(item.id);
    }
  }

  /**
   * The retention review of the monitoring launch, after the trial stated in config.ts (RETENTION_TEST). The
   * outcome is computed from the books: monitoring revenue and monitoring costs over the trial, and paying
   * subscribers. Only then is the change recorded, with `evaluated: true` and the outcome the test produced.
   */
  #retentionReview(): void {
    const d = this.#desk;
    if (!this.monitorLaunchedAt || this.retentionReviewed) return;
    const from = Date.parse(this.monitorLaunchedAt);
    if (d.clock.ms() - from < RETENTION_TEST.trial_days * DAY_MS) return;
    this.retentionReviewed = true;
    const inTrial = d.log.events.filter((e) => e.type === "money.moved" && e.product === "monitoring" && Date.parse(e.ts) >= from);
    const sum = (cat: string) => inTrial.filter((e) => e.type === "money.moved" && e.category === cat).reduce((s, e) => s + (e.type === "money.moved" ? e.money.amount : 0), 0);
    const revenue = sum("revenue");
    const cost = sum("spend");
    const subs = d.monitor.subscribers.size;
    const outcome = revenue < cost ? "worse" : subs >= RETENTION_TEST.min_subscribers && revenue > cost ? "improved" : "neutral";
    const retained = outcome !== "worse";
    const money = (c: number) => fmtMoney({ amount: c, currency: "USD" });
    const test = `test stated at launch: improved if ≥${RETENTION_TEST.min_subscribers} paying subscribers and monitoring revenue above its costs over ${RETENTION_TEST.trial_days} days; worse if revenue below costs; else neutral`;
    const e = d.log.append({
      type: "process.changed",
      agent: this.id,
      domain: "operations",
      initiated_by: "ai",
      change: "role_created",
      retained,
      evaluated: true,
      outcome,
      summary: `monitor role and monitoring subscription: ${outcome} (${subs} paying subscribers, revenue ${money(revenue)}, costs ${money(cost)} over ${RETENTION_TEST.trial_days} days; ${test}); ${retained ? "retained" : "not retained"}`,
    });
    d.story(
      `Operator ran the stated retention test on the monitoring launch: ${subs} paying subscribers, monitoring revenue ${money(revenue)} against costs of ${money(cost)} over ${RETENTION_TEST.trial_days} days. Outcome: ${outcome}; the role is ${retained ? "retained" : "not retained"}.`,
      {
        agent: this.id,
        event: e.id,
        notable: `The stated retention test on the monitoring launch came out ${outcome}: ${subs} paying subscribers, ${money(revenue)} of monitoring revenue against ${money(cost)} of monitoring costs in ${RETENTION_TEST.trial_days} days.`,
      },
    );
  }

  // --- 6. partnerships ----------------------------------------------------------

  /** Another ZHC proposes a joint project. Operational decision, within the operator's mandate, after checking its published rating. */
  async receivePartnerProposal(p: { partner: string; name: string; contract: string; summary: string }): Promise<boolean> {
    const d = this.#desk;
    d.governor.assertRunning();
    const check = await this.counterpartyCheck(p.partner);
    if (!check.ok) {
      d.story(`Operator declined ${p.name}'s proposal: ${check.reason}.`, { agent: this.id });
      return false;
    }
    const out = d.governor.authorize(this.id, { action: "decision.make", domain: "operations", tier: "operational", summary: `join ${p.contract} with ${p.name} (${check.profile}): ${p.summary}` });
    if (out.status !== "allowed") return false;
    const attestations = [...d.engagements.values()].filter((e) => e.attestation).length;
    this.collaborations.set(p.contract, { partner: p.partner, name: p.name, contract: p.contract, started_at: d.clock.now(), attestations_at_start: attestations, milestones: 0 });
    d.story(`Operator joined a pilot with ${p.name} (${check.profile}): ${p.summary}.`, { agent: this.id });
    return true;
  }

  /** Milestone 1 is ours: deliver the first batch of attestations the partner can underwrite against. */
  #collaborationProgress(): void {
    const d = this.#desk;
    const attestations = [...d.engagements.values()].filter((e) => e.attestation).length;
    for (const c of this.collaborations.values()) {
      if (c.milestones === 0 && attestations - c.attestations_at_start >= 5) this.#milestone(c, "delivered five new signed attestations and the verification guide to the partner");
    }
  }

  /** Milestone 2 is the partner's: they confirm their side (e.g. a backtest) is done. */
  partnerConfirmsMilestone(contract: string, what: string): boolean {
    const c = this.collaborations.get(contract);
    if (!c || c.milestones !== 1) return false;
    this.#milestone(c, what);
    return true;
  }

  #milestone(c: Collaboration, what: string): void {
    const d = this.#desk;
    c.milestones++;
    d.log.append({ type: "task.completed", agent: this.id, domain: "operations", actor: "ai", touch: "none" });
    const e = d.log.append({ type: "network.collaboration", agent: this.id, domain: "operations", counterparty: c.partner, contract: c.contract, milestones_completed: c.milestones });
    d.story(`${c.contract} milestone ${c.milestones} with ${c.name}: ${what}.`, {
      agent: this.id,
      event: e.id,
      notable: c.milestones === 2 ? `The joint pilot with ${c.name}, a simulated autonomous insurer, completed its second milestone.` : undefined,
    });
  }

  // --- persistence ---------------------------------------------------------------

  snapshot(): unknown {
    return {
      vendor: this.vendor,
      lastPriceChange: this.lastPriceChange,
      pendingPricing: [...this.#pendingPricing.entries()],
      proposal: this.proposal,
      monitorLaunchedAt: this.monitorLaunchedAt,
      retentionReviewed: this.retentionReviewed,
      collaborations: [...this.collaborations.values()],
      mandateProposals: [...this.#mandateProposals.entries()],
      declined: [...this.#declined.entries()],
      lastCostDay: this.#lastCostDay,
    };
  }

  restore(s: Record<string, unknown> | undefined): void {
    if (!s) return;
    this.vendor = s.vendor as typeof this.vendor;
    this.lastPriceChange = s.lastPriceChange as typeof this.lastPriceChange;
    for (const [k, v] of s.pendingPricing as [Product, string][]) this.#pendingPricing.set(k, v);
    this.proposal = s.proposal as typeof this.proposal;
    this.monitorLaunchedAt = s.monitorLaunchedAt as string | undefined;
    this.retentionReviewed = s.retentionReviewed as boolean;
    for (const c of s.collaborations as Collaboration[]) this.collaborations.set(c.contract, c);
    for (const [k, v] of (s.mandateProposals ?? []) as [string, { agent: AgentId; at: string }][]) this.#mandateProposals.set(k, v);
    for (const [k, v] of (s.declined ?? []) as [string, string][]) this.#declined.set(k, v);
    this.#lastCostDay = s.lastCostDay as string | undefined;
  }
}
