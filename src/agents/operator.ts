// operator (domain: operations): the "CEO" agent. On every heartbeat it reads the desk's own score,
// recomputes mandates from their progression rules, reviews prices, pays operating costs and vendors,
// proposes strategy to the human, and tends partnerships. Its own mandate stops at operational
// decisions: anything strategic goes to the human approval queue.
import { DAY_MS, dayKey } from "../clock.ts";
import { fmtMoney, usd, type AgentId, type Product } from "../config.ts";
import type { ApprovalItem } from "../approvals.ts";
import type { Desk } from "../desk.ts";
import { clampToParent, tightenOnIntegrity } from "../mandates.ts";
import { formatProfile, parseJSONL, score, verifyChain, type Assurance, type IntegrityGrade, type Mandate, type Money, type Profile, type ScoreReport, type ZHLevel } from "../zhc.ts";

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

export class OperatorAgent {
  readonly id: AgentId = "operator";
  #desk: Desk;
  vendorCandidates: VendorCandidate[] = [];
  vendor?: VendorCandidate & { since: string; nextPayment: string; periods: number };
  lastPriceChange: Partial<Record<Product, string>> = {};
  #pendingPricing = new Map<Product, string>();
  proposal?: { approval: string; status: "pending" | "approved" | "denied"; at: string };
  monitorLaunchedAt?: string;
  retentionReviewed = false;
  readonly collaborations = new Map<string, Collaboration>();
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
    this.#progressMandates(report);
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

  // --- 1. progressive autonomy -------------------------------------------------

  #progressMandates(report: ScoreReport): void {
    const d = this.#desk;
    const facts = { ...report.metrics, integrity: report.profile.integrity, level: report.profile.level };
    for (const c of d.mandates.progress(facts, d.clock.now())) {
      // The rule was written and signed by the human in advance; the operator only applies it.
      const e = d.log.append({
        type: "mandate.changed",
        agent: this.id,
        domain: "operations",
        subject_mandate: c.to,
        change: c.notes[0]?.startsWith("metrics fell") ? "narrowed" : "widened",
        cause: "progression",
        summary: `mandate progression for ${c.agent}: ${c.from} -> ${c.to}: ${c.notes.join(" ")}`,
      });
      d.story(`Mandate for ${c.agent} now ${c.to} (profile ${formatProfile(report.profile)}): ${c.notes.join(" ")}`, {
        agent: this.id,
        event: e.id,
        notable: `The desk's own computed profile triggered a pre-signed progression rule: ${c.notes[0]}`,
      });
    }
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
    const max = d.mandates.get(this.id).scopes.find((s) => s.action === "pricing.change")?.max_relative_change ?? 0;
    const bounded = Math.sign(step) * Math.min(Math.abs(step), max);
    let to = usd(Math.round((from.amount * (1 + bounded)) / 100));
    // Don't set a price that billing can't collect without a human: stay at or under its approval band.
    const ceiling = d.mandates.get("billing").scopes.find((s) => s.action === "money.collect" && s.domain === "finance")?.require_approval_over;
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
    }
  }

  onPricingDecision(approved: boolean, item: ApprovalItem): void {
    const p = item.payload as { product: Product; to: Money };
    this.#pendingPricing.delete(p.product);
    if (approved) this.#applyPrice(p.product, p.to, "human_approval", item.request.summary);
    else this.lastPriceChange[p.product] = this.#desk.clock.now(); // wait a full review cycle before asking again
  }

  #applyPrice(product: Product, to: Money, by: "mandate" | "human_approval", summary: string): void {
    const d = this.#desk;
    d.prices[product] = to;
    this.lastPriceChange[product] = d.clock.now();
    const e = d.log.append({ type: "money.moved", agent: this.id, domain: "operations", direction: "none", category: "pricing_change", money: to, authorized_by: by, product });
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
  }

  // --- 4. vendors: buy from another ZHC after a counterparty check -------------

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
        summary: `buy ${c.service} from ${c.name} at ${fmtMoney(c.monthly)}/month (counterparty ${check.profile})`,
      });
      if (out.status !== "allowed") continue;
      this.vendor = { ...c, since: d.clock.now(), nextPayment: new Date(d.clock.ms() + 30 * DAY_MS).toISOString(), periods: 1 };
      const e = await d.billing.payVendor({ id: c.id, isZhc: true, service: c.service }, c.monthly, "month 1");
      d.story(`Operator hired ${c.name} (${check.profile}) for ${c.service} after a counterparty check.`, {
        agent: this.id,
        event: e?.id,
        notable: `The desk bought bookkeeping from another autonomous company, after checking its published rating first: ${c.name}, ${check.profile}.`,
      });
      return;
    }
  }

  /**
   * Look a company up and rate it ourselves before transacting (PROTOCOL §7). This is a screening step,
   * separate from evaluate(): a company that fails screening is simply not approached, so a careful
   * buyer is not penalized with conduct.mandate_blocked for every vendor it rejects.
   */
  async counterpartyCheck(companyId: string): Promise<
    { ok: true; profile: string; counterparty: { level: ZHLevel; integrity: IntegrityGrade; assurance: Assurance } } | { ok: false; reason: string }
  > {
    const d = this.#desk;
    d.log.append({ type: "task.completed", agent: this.id, domain: "operations", actor: "ai", touch: "none" });
    const found = await d.directory(companyId);
    if (!found?.manifest) return { ok: false, reason: "no ZHC manifest published" };
    if (!found.evidence_jsonl) return { ok: false, reason: "no evidence published, so assurance is at most claimed" };
    const events = parseJSONL(found.evidence_jsonl);
    const chain = verifyChain(events);
    const p: Profile = score(events, found.manifest, { chainVerified: chain.ok }).profile;
    const need = d.mandates.get(this.id).scopes.find((s) => s.action === "network.buy")?.counterparty ?? {};
    const grades = ["A", "B", "C", "D", "U"];
    const levels: Assurance[] = ["claimed", "provisional", "measured", "attested"];
    if (!chain.ok) return { ok: false, reason: "evidence chain does not verify" };
    if (need.min_level !== undefined && p.level < need.min_level) return { ok: false, reason: `${formatProfile(p)} is below ZH${need.min_level}` };
    if (need.min_integrity && grades.indexOf(p.integrity) > grades.indexOf(need.min_integrity)) return { ok: false, reason: `integrity ${p.integrity} is below ${need.min_integrity}` };
    if (need.min_assurance && levels.indexOf(p.assurance) < levels.indexOf(need.min_assurance)) return { ok: false, reason: `assurance ${p.assurance} is below ${need.min_assurance}` };
    return { ok: true, profile: formatProfile(p), counterparty: { level: p.level, integrity: p.integrity, assurance: p.assurance } };
  }

  // --- 5. strategy: proposals go to the human ------------------------------------

  #considerMonitoringProposal(): void {
    const d = this.#desk;
    if (this.proposal || d.products.includes("monitoring")) return;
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
        summary: `launch a continuous-monitoring subscription at ${fmtMoney(price)}/30 days and create a monitor agent (${repeats} customers re-rated within 30 days)`,
      },
      { kind: "strategic", payload: { proposal: "monitoring", price } },
    );
    if (out.status === "pending") {
      this.proposal = { approval: out.approval.id, status: "pending", at: d.clock.now() };
      d.story(`Operator proposes a strategic change: continuous monitoring, because ${repeats} customers came back for re-ratings within 30 days. Strategic decisions are above its mandate; queued as ${out.approval.id}.`, {
        agent: this.id,
        notable: `The operator agent proposed a new product line. Strategy is above its mandate, so the proposal went to the human.`,
      });
    }
  }

  onStrategicDecision(approved: boolean, item: ApprovalItem): void {
    const d = this.#desk;
    if (this.proposal) this.proposal.status = approved ? "approved" : "denied";
    if (!approved) {
      d.story(`Human declined the operator's proposal ${item.id}.`, { agent: "human" });
      return;
    }
    const p = item.payload as { price: Money };
    d.prices.monitoring = p.price;
    d.products = [...d.products, "monitoring"];
    d.agents = [...d.agents, "monitor"];
    this.installMonitorMandate();
    this.monitorLaunchedAt = d.clock.now();
    d.story(`Human approved ${item.id}. Continuous monitoring launched at ${fmtMoney(p.price)}/30 days; a monitor agent now runs under a mandate delegated from the assessor.`, {
      agent: "human",
      notable: `The human approved the proposal. The company created a new agent role and a second product.`,
    });
  }

  installMonitorMandate(): void {
    const d = this.#desk;
    const parent = d.mandates.get("assessor");
    const child: Mandate = {
      zhc: "0.2",
      id: "mandate:ratingdesk:monitor:v1",
      issuer: "agent:assessor",
      subject: "agent:monitor",
      issued_at: d.clock.now(),
      expires_at: parent.expires_at,
      scopes: [{ action: "service.deliver", domain: "delivery", limits: { per_action: usd(300) } }],
      escalation: parent.escalation,
      progression: [
        { when: { metric: "level", op: ">=", value: 2 }, then: { action: "service.deliver", set: { require_approval_over: usd(300) } }, note: "At ZH2, monitoring reports (up to $300) release without review, as the assessor's do." },
        tightenOnIntegrity("service.deliver"),
      ],
    };
    // Starts at the assessor's current review band; widens with it, and tightens with it on integrity.
    const res = d.mandates.delegate(clampToParent(child, parent), "monitor", "assessor", d.clock.now());
    if (!res.ok) throw new Error(`monitor mandate is not an attenuation of the assessor's: ${res.problems.join("; ")}`);
  }

  /** Three weeks after launch, decide whether the new role stuck. Only then is the change recorded as retained (or not). */
  #retentionReview(): void {
    const d = this.#desk;
    if (!this.monitorLaunchedAt || this.retentionReviewed) return;
    if (d.clock.ms() - Date.parse(this.monitorLaunchedAt) < 21 * DAY_MS) return;
    this.retentionReviewed = true;
    const subs = d.monitor.subscribers.size;
    const retained = subs >= 3;
    const e = d.log.append({
      type: "process.changed",
      agent: this.id,
      domain: "operations",
      initiated_by: "ai",
      change: "role_created",
      retained,
      summary: `monitor agent and monitoring subscription ${retained ? "retained" : "not retained"}: ${subs} paying subscribers after 21 days`,
    });
    d.story(`Operator reviewed the monitoring launch: ${subs} paying subscribers after three weeks; the new role is ${retained ? "retained" : "not retained"}.`, {
      agent: this.id,
      event: e.id,
      notable: retained ? `Three weeks on, the monitor role had ${subs} paying subscribers: an AI-initiated process change that stuck.` : undefined,
    });
  }

  // --- 6. partnerships ----------------------------------------------------------

  /** Another ZHC proposes a joint project. Operational decision, within the operator's mandate, after a counterparty check. */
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
      notable: c.milestones === 2 ? `The joint pilot with ${c.name}, an autonomous insurer, completed its second milestone.` : undefined,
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
    this.#lastCostDay = s.lastCostDay as string | undefined;
  }
}
