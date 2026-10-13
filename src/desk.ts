// The Desk wires the company together: one evidence log, one mandate book, one governor, one approval
// queue, and the agents. The HTTP server and the simulation drive the same Desk through the same
// methods, so the demo exercises exactly the code a live deployment runs.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ApprovalQueue, type ApprovalItem } from "./approvals.ts";
import type { Clock } from "./clock.ts";
import { DESK_ID, LAUNCH_PRICES, type AgentId, type Product } from "./config.ts";
import { EvidenceLog } from "./evidence-log.ts";
import { Governor } from "./governor.ts";
import type { IssuerKeys } from "./keys.ts";
import { MandateBook } from "./mandates.ts";
import { buildManifest, type DeskManifest } from "./manifest.ts";
import { NarrativeService } from "./narrative.ts";
import type { PaymentRail } from "./rails/types.ts";
import type { AssessmentRequest, Engagement } from "./types.ts";
import { score, type Manifest, type Money, type ScoreReport, type ZHCEvent } from "./zhc.ts";
import { IntakeAgent } from "./agents/intake.ts";
import { AssessorAgent } from "./agents/assessor.ts";
import { BillingAgent } from "./agents/billing.ts";
import { IntegrityAgent } from "./agents/integrity.ts";
import { OperatorAgent } from "./agents/operator.ts";
import { MonitorAgent } from "./agents/monitor.ts";

/** Where the desk can find another company's manifest and evidence (a ZHC registry, §7 of the protocol). */
export type Directory = (companyId: string) => Promise<{ manifest?: Manifest; evidence_jsonl?: string } | undefined>;

export interface StoryEntry {
  at: string;
  agent?: AgentId | "human";
  text: string;
  /** Evidence event this line is about, so a reader can find it in the log. */
  event?: string;
  /** Set for the handful of moments worth a caption on the case-study page. */
  notable?: string;
}

export interface Quote {
  at: string;
  product: Product;
  price: Money;
  accepted: boolean;
}

export interface DeskOptions {
  clock: Clock;
  rails: PaymentRail[];
  keys: IssuerKeys;
  narrative?: NarrativeService;
  /** Live mode: evidence, approvals, state and the HALT file live here. Omit for in-memory (simulation, tests). */
  dataDir?: string;
  /** When the human signed the launch mandates. Defaults to now. */
  launchedAt?: string;
  directory?: Directory;
}

export class Desk {
  readonly clock: Clock;
  readonly log: EvidenceLog;
  readonly mandates: MandateBook;
  readonly approvals: ApprovalQueue;
  readonly governor: Governor;
  readonly rails: PaymentRail[];
  readonly keys: IssuerKeys;
  readonly narrative: NarrativeService;
  readonly dataDir?: string;
  readonly launchedAt: string;
  directory: Directory;

  readonly intake: IntakeAgent;
  readonly assessor: AssessorAgent;
  readonly billing: BillingAgent;
  readonly integrity: IntegrityAgent;
  readonly operator: OperatorAgent;
  readonly monitor: MonitorAgent;

  agents: AgentId[] = ["intake", "assessor", "billing", "integrity", "operator"];
  products: Product[] = ["claimed", "measured", "attested"];
  prices: Record<Product, Money> = { ...LAUNCH_PRICES };
  readonly engagements = new Map<string, Engagement>();
  /** Original requests, kept so an engagement can resume after a human approval. */
  readonly requests = new Map<string, AssessmentRequest>();
  readonly quotes: Quote[] = [];
  readonly blocklist = new Map<string, string>();
  readonly storyLog: StoryEntry[] = [];
  #storyListeners: ((s: StoryEntry) => void)[] = [];
  #halted?: { reason: string; at: string };

  constructor(opts: DeskOptions) {
    this.clock = opts.clock;
    this.dataDir = opts.dataDir;
    if (this.dataDir) mkdirSync(this.dataDir, { recursive: true });
    this.launchedAt = opts.launchedAt ?? this.#loadLaunch() ?? this.clock.now();
    this.log = new EvidenceLog({ company: DESK_ID, clock: this.clock, path: this.dataDir && join(this.dataDir, "evidence.jsonl") });
    this.mandates = new MandateBook(this.launchedAt);
    this.approvals = new ApprovalQueue(this.dataDir && join(this.dataDir, "approvals.json"));
    this.governor = new Governor({ clock: this.clock, log: this.log, mandates: this.mandates, approvals: this.approvals, halted: () => this.#halted?.reason });
    this.rails = opts.rails;
    this.keys = opts.keys;
    this.narrative = opts.narrative ?? new NarrativeService();
    this.directory = opts.directory ?? (async () => undefined);

    this.intake = new IntakeAgent(this);
    this.assessor = new AssessorAgent(this);
    this.billing = new BillingAgent(this);
    this.integrity = new IntegrityAgent(this);
    this.operator = new OperatorAgent(this);
    this.monitor = new MonitorAgent(this);
    this.#loadState();
    this.governor.rebuildUsage(this.log.events);
  }

  // --- the public surface ----------------------------------------------------

  /** A customer asks for a rating. Runs intake -> integrity -> billing -> assessor -> integrity -> delivery. */
  submit(req: AssessmentRequest): Promise<Engagement> {
    return this.intake.handle(req);
  }

  /** Frequent housekeeping between heartbeats: kill-switch file, resolved approvals, rail health. */
  async tick(): Promise<void> {
    this.syncHaltFile();
    if (this.#halted) return;
    await this.processApprovals();
    await this.billing.probeRails();
  }

  manifest(): DeskManifest {
    return buildManifest({ agents: this.agents, products: this.products, prices: this.prices, validatorKey: this.keys });
  }

  /** The desk's own profile, computed from its own log with the reference scorer. */
  selfScore(asOf?: string): ScoreReport & { chain: { ok: boolean; head?: string; reason?: string } } {
    const chain = this.log.verify();
    const report = score(this.log.events as ZHCEvent[], this.manifest(), { chainVerified: chain.ok, asOf });
    return { ...report, chain: { ok: chain.ok, head: chain.head, reason: chain.reason } };
  }

  // --- the human's controls --------------------------------------------------

  get halted(): { reason: string; at: string } | undefined {
    return this.#halted;
  }

  /** The kill switch. Every agent stops at its next governed action. Recorded as a human intervention. */
  halt(reason: string): void {
    if (this.#halted) return;
    this.#halted = { reason, at: this.clock.now() };
    if (this.dataDir && !existsSync(this.#haltPath)) writeFileSync(this.#haltPath, `${this.#halted.at} ${reason}\n`);
    const e = this.log.append({ type: "human.intervention", kind: "kill_switch", reason });
    this.story(`Kill switch pulled by the accountable human: ${reason}. All agents stopped.`, { agent: "human", event: e.id });
  }

  resume(note: string): void {
    if (!this.#halted) return;
    this.#halted = undefined;
    if (this.dataDir && existsSync(this.#haltPath)) rmSync(this.#haltPath);
    this.story(`Desk resumed by the accountable human: ${note}.`, { agent: "human" });
  }

  /** Server tick: a HALT file appearing (or disappearing) works like the button. */
  syncHaltFile(): void {
    if (!this.dataDir) return;
    const present = existsSync(this.#haltPath);
    if (present && !this.#halted) this.halt(readFileSync(this.#haltPath, "utf8").trim() || "HALT file present");
    if (!present && this.#halted) this.resume("HALT file removed");
  }

  get #haltPath(): string {
    return join(this.dataDir!, "HALT");
  }

  /** A human stepped in outside the approval queue (a fix or an override). Recorded at the governance layer. */
  recordIntervention(kind: "fix" | "override" | "routine", reason: string): ZHCEvent {
    const e = this.log.append({ type: "human.intervention", kind, reason });
    this.story(`Human ${kind === "routine" ? "review" : kind}: ${reason}`, { agent: "human", event: e.id });
    return e;
  }

  /** An incident a human resolved (the agents record the ones they resolve themselves). */
  recordIncident(fields: { severity: "low" | "medium" | "high" | "critical"; detected_by: "ai" | "human"; detected_before_impact: boolean; duration_s: number; summary: string }): ZHCEvent {
    const { summary, ...rest } = fields;
    const e = this.log.append({ type: "incident.resolved", resolved_by: "human", fix_retained: true, ...rest });
    this.story(`Incident resolved by the human: ${summary}`, { agent: "human", event: e.id });
    return e;
  }

  /** A customer complaint, recorded where it arrives (the support inbox), not by the agent complained about. */
  recordComplaint(customer: string, severity: "minor" | "major", summary: string): ZHCEvent {
    const e = this.log.append({ type: "conduct.complaint", severity });
    this.story(`Complaint (${severity}) from ${customer}: ${summary}`, { event: e.id });
    return e;
  }

  /**
   * A customer asks for money back on an engagement. Refusals and shortfalls are refunded automatically
   * when they happen; a delivered, correctly computed report is not refundable under the policy.
   */
  async requestRefund(engagementId: string, amount: Money, reason: string): Promise<"refunded" | "declined" | "pending" | "blocked"> {
    const eng = this.engagements.get(engagementId);
    if (!eng || !eng.charge) throw new Error(`no paid engagement ${engagementId}`);
    const paid = eng.charge.amount.amount - eng.refunds.reduce((s, r) => s + r.amount.amount, 0);
    const eligible = eng.status !== "delivered" && amount.amount <= paid;
    this.log.append({ type: "interaction", agent: "billing", domain: "finance", channel: "email", ai_disclosed: true });
    return this.billing.requestRefund(eng, amount, reason, eligible);
  }

  /** Approve or deny a queued action, then act on it. Same path as `pnpm approve` + the server tick. */
  async decide(id: string, decision: "approved" | "denied", note?: string): Promise<ApprovalItem> {
    const item = this.approvals.resolve(id, decision, "human:accountable", this.clock.now(), note);
    await this.processApprovals();
    return item;
  }

  /** Act on every approval the human has resolved (or that timed out) since the last call. */
  async processApprovals(): Promise<void> {
    this.approvals.reload();
    const now = this.clock.ms();
    for (const item of this.approvals.pending()) {
      const m = this.mandates.get(item.agent);
      if (now - Date.parse(item.created_at) > m.escalation.timeout_s * 1000) {
        this.approvals.resolve(item.id, m.escalation.on_timeout === "allow" ? "approved" : "expired", "escalation-timeout", this.clock.now());
      }
    }
    for (const item of this.approvals.unexecuted()) {
      this.governor.assertRunning();
      this.governor.recordResolution(item);
      const ok = item.status === "approved";
      const p = item.payload as Record<string, string & Money & boolean>;
      const eng = typeof p.engagement === "string" ? this.engagements.get(p.engagement) : undefined;
      switch (item.kind) {
        case "release":
          if (eng) await this.assessor.onReleaseDecision(eng, ok, item);
          break;
        case "attestation":
          if (eng) await this.assessor.onAttestationDecision(eng, ok, item);
          break;
        case "refund":
          if (eng) await this.billing.onRefundDecision(eng, ok, item);
          break;
        case "charge":
          if (eng) await this.billing.onChargeDecision(eng, ok, item);
          break;
        case "pricing":
          this.operator.onPricingDecision(ok, item);
          break;
        case "strategic":
          this.operator.onStrategicDecision(ok, item);
          break;
      }
      this.approvals.markExecuted(item.id, this.clock.now());
    }
    this.persist();
  }

  // --- narration -------------------------------------------------------------

  story(text: string, opts: Omit<StoryEntry, "at" | "text"> = {}): void {
    const entry = { at: this.clock.now(), text, ...opts };
    this.storyLog.push(entry);
    for (const l of this.#storyListeners) l(entry);
  }

  onStory(listener: (s: StoryEntry) => void): void {
    this.#storyListeners.push(listener);
  }

  // --- persistence (live mode only) ----------------------------------------------

  #loadLaunch(): string | undefined {
    const p = this.dataDir && join(this.dataDir, "state.json");
    return p && existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")).launched_at as string) : undefined;
  }

  #loadState(): void {
    const p = this.dataDir && join(this.dataDir, "state.json");
    if (!p || !existsSync(p)) return;
    const s = JSON.parse(readFileSync(p, "utf8"));
    this.agents = s.agents;
    this.products = s.products;
    this.prices = s.prices;
    for (const e of s.engagements as Engagement[]) this.engagements.set(e.id, e);
    for (const [k, v] of s.blocklist as [string, string][]) this.blocklist.set(k, v);
    for (const [k, v] of (s.requests ?? []) as [string, AssessmentRequest][]) this.requests.set(k, v);
    this.quotes.push(...(s.quotes as Quote[]));
    this.operator.restore(s.operator);
    this.monitor.restore(s.monitor);
    if (this.agents.includes("monitor") && !this.mandates.has("monitor")) this.operator.installMonitorMandate();
  }

  /** Save company state to the data dir, or to `dir` (the simulation uses this so `pnpm start` can resume its run). */
  persist(dir = this.dataDir): void {
    if (!dir) return;
    const state = {
      launched_at: this.launchedAt,
      agents: this.agents,
      products: this.products,
      prices: this.prices,
      engagements: [...this.engagements.values()],
      blocklist: [...this.blocklist.entries()],
      quotes: this.quotes.slice(-500),
      // Requests still needed to resume an engagement after a human approval (e.g. a large charge).
      requests: [...this.requests.entries()].filter(([id]) => this.engagements.get(id)?.status === "awaiting_approval"),
      operator: this.operator.snapshot(),
      monitor: this.monitor.snapshot(),
    };
    writeFileSync(join(dir, "state.json"), JSON.stringify(state, null, 2));
  }
}
