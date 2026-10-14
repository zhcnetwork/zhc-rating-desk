// The Desk wires the harness together: one evidence log, one mandate book, one governor, one approval queue,
// and the governed software roles. The HTTP server and the simulation drive the same Desk through the same
// methods, so the demo exercises exactly the code a live deployment runs.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ApprovalQueue, type ApprovalItem } from "./approvals.ts";
import type { Clock } from "./clock.ts";
import { ACCOUNTABLE_HUMAN, DESK_ID, fmtMoney, LAUNCH_PRICES, type AgentId, type Product } from "./config.ts";
import { EvidenceLog } from "./evidence-log.ts";
import { Governor, type ExecutionOutcome } from "./governor.ts";
import type { IssuerKeys, SigningKeys } from "./keys.ts";
import { baseMandates, clampToParent, describeScopeChanges, MandateBook, monitorTemplate, wider, type WideningProposal } from "./mandates.ts";
import { buildManifest, type DeskManifest } from "./manifest.ts";
import { NarrativeService } from "./narrative.ts";
import type { PaymentRail } from "./rails/types.ts";
import type { AssessmentRequest, Engagement } from "./types.ts";
import { isValidMoney, mandateKeyResolver, score, signMandate, type Actor, type Manifest, type Mandate, type Money, type ScoreReport, type ZHCEvent } from "./zhc.ts";
import { BadRequestError, IntakeAgent } from "./agents/intake.ts";
import { AssessorAgent } from "./agents/assessor.ts";
import { BillingAgent } from "./agents/billing.ts";
import { IntegrityAgent } from "./agents/integrity.ts";
import { OperatorAgent } from "./agents/operator.ts";
import { MonitorAgent } from "./agents/monitor.ts";

/** Where the desk can find another company's manifest and evidence (a ZHC registry, §7 of the protocol). */
export type Directory = (companyId: string) => Promise<{ manifest?: Manifest; evidence_jsonl?: string; refused?: string } | undefined>;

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

/** What the desk learned when it acted on a resolved approval. */
export interface ApprovalDecision {
  item: ApprovalItem;
  /** The human approved it. */
  approved: boolean;
  /** It also passed the re-check against the mandates in force now, and holds a reservation. */
  executed: boolean;
  reservation?: string;
  /** Why it did not execute. */
  reason?: string;
}

export interface DeskOptions {
  clock: Clock;
  rails: PaymentRail[];
  /** Validator key: signs attestations. */
  keys: IssuerKeys;
  /** Mandate-signing keys: the accountable human's, and each delegating agent's. */
  signers: SigningKeys;
  narrative?: NarrativeService;
  /** Live mode: evidence, approvals, state, reservations and the HALT file live here. Omit for in-memory (simulation, tests). */
  dataDir?: string;
  /** When the human signed the launch mandates. Defaults to now. */
  launchedAt?: string;
  directory?: Directory;
  /** Source of per-engagement access tokens. The simulation passes a seeded one; live mode uses 32 random bytes. */
  tokens?: () => string;
}

export const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");

export class Desk {
  readonly clock: Clock;
  readonly log: EvidenceLog;
  readonly mandates: MandateBook;
  readonly approvals: ApprovalQueue;
  readonly governor: Governor;
  readonly rails: PaymentRail[];
  readonly keys: IssuerKeys;
  readonly signers: SigningKeys;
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
  /** Problems found when restoring state (e.g. a mandate that no longer verifies). */
  readonly restoreProblems: string[] = [];
  #storyListeners: ((s: StoryEntry) => void)[] = [];
  #halted?: { reason: string; at: string };
  /** Approvals the kill switch voided; re-requested when the desk resumes. */
  #lapsed: ApprovalItem[] = [];
  #tokens: () => string;
  /** Approval processing runs one at a time: an HTTP decision, the CLI's file and the tick can't execute an item twice. */
  #approvalRun: Promise<void> = Promise.resolve();

  constructor(opts: DeskOptions) {
    this.clock = opts.clock;
    this.dataDir = opts.dataDir;
    if (this.dataDir) mkdirSync(this.dataDir, { recursive: true });
    const state = this.#readState();
    this.launchedAt = opts.launchedAt ?? (state?.launched_at as string | undefined) ?? this.clock.now();
    this.log = new EvidenceLog({ company: DESK_ID, clock: this.clock, path: this.dataDir && join(this.dataDir, "evidence.jsonl") });
    this.keys = opts.keys;
    this.signers = opts.signers;
    // Mandates verify only against the manifest's mandate-signing keys, never its validator key.
    this.mandates = new MandateBook(() => mandateKeyResolver(this.manifest()));
    this.approvals = new ApprovalQueue(this.dataDir && join(this.dataDir, "approvals.json"));
    this.rails = opts.rails;
    this.narrative = opts.narrative ?? new NarrativeService();
    this.directory = opts.directory ?? (async () => undefined);
    this.#tokens = opts.tokens ?? (() => randomBytes(32).toString("base64url"));

    this.intake = new IntakeAgent(this);
    this.assessor = new AssessorAgent(this);
    this.billing = new BillingAgent(this);
    this.integrity = new IntegrityAgent(this);
    this.operator = new OperatorAgent(this);
    this.monitor = new MonitorAgent(this);
    if (state) this.#loadState(state);
    // Launch mandates are signed once, for a desk with no mandate history. A restored mandate that no longer
    // verifies is not re-issued: its role can do nothing until the human signs a new one.
    if (!state?.mandates) this.#launch();
    this.governor = new Governor({
      clock: this.clock,
      log: this.log,
      mandates: this.mandates,
      approvals: this.approvals,
      halted: () => this.#halted?.reason,
      reservationsPath: this.dataDir && join(this.dataDir, "reservations.json"),
    });
    // A desk that restarts halted stays halted; if its HALT file was deleted while it was down, the first tick
    // resumes it (re-requesting what lapsed). A HALT file that appeared while it was down is a new halt.
    const recorded = state?.halted as { reason: string; at: string } | undefined;
    if (recorded) this.#halted = recorded;
    else if (this.dataDir && existsSync(this.#haltPath)) this.halt(readFileSync(this.#haltPath, "utf8").trim() || "HALT file present");
  }

  // --- the public surface ----------------------------------------------------

  /** A customer asks for a rating. Runs intake -> integrity -> billing -> assessor -> integrity -> delivery. */
  async submit(req: AssessmentRequest): Promise<Engagement> {
    return (await this.intake.handle(req)).engagement;
  }

  /** Same as submit(), and also returns the engagement's access token (once; only its hash is stored). */
  submitWithToken(req: AssessmentRequest): Promise<{ engagement: Engagement; token?: string; replay?: boolean }> {
    return this.intake.handle(req);
  }

  newAccessToken(): string {
    return this.#tokens();
  }

  /** Does this bearer token open this engagement? Compared by hash, in constant time. */
  checkAccessToken(eng: Engagement, token: string | undefined): boolean {
    if (!token || !eng.access_token_sha256) return false;
    const a = Buffer.from(tokenHash(token), "hex");
    const b = Buffer.from(eng.access_token_sha256, "hex");
    return a.length === b.length && timingSafeEqual(a, b);
  }

  /**
   * Frequent housekeeping: the kill-switch file, payment reconciliation, resolved approvals, rail health.
   * Reconciliation runs even while halted: finishing and recording an external call that was already in flight
   * is not a new governed action.
   */
  async tick(): Promise<void> {
    await this.syncHaltFile();
    await this.billing.reconcile();
    if (this.#halted) return;
    await this.processApprovals();
    await this.billing.probeRails();
  }

  manifest(): DeskManifest {
    const signingKeys: Record<string, { kid: string; publicKeyPem: string }> = { [ACCOUNTABLE_HUMAN]: this.signers.human };
    for (const [a, k] of Object.entries(this.signers.agents)) if (k) signingKeys[`agent:${a}`] = k;
    return buildManifest({ agents: this.agents, products: this.products, prices: this.prices, validatorKey: this.keys, signingKeys });
  }

  /** The desk's own profile, computed from its own log with the reference scorer, as of `asOf` (default: now). */
  selfScore(asOf: string = this.clock.now()): ScoreReport & { chain: { ok: boolean; head?: string; reason?: string } } {
    const chain = this.log.verify();
    const report = score(this.log.events as ZHCEvent[], this.manifest(), { chainVerified: chain.ok, asOf });
    return { ...report, chain: { ok: chain.ok, head: chain.head, reason: chain.reason } };
  }

  // --- mandates: signed grants, signed widenings, delegation ------------------------

  /** At first start the accountable human signs one mandate per role. */
  #launch(): void {
    const at = this.launchedAt;
    for (const [agent, m] of Object.entries(baseMandates(at)) as [AgentId, Mandate][]) {
      const signed = signMandate(m, this.signers.human.privateKey, this.signers.human.kid);
      const res = this.mandates.install(agent, signed);
      if (!res.ok) throw new Error(`launch mandate for ${agent} refused: ${res.problems.join("; ")}`);
      this.mandates.record({ at, agent, mandate: signed.id, change: "issued", cause: "issuer", signed_by: ACCOUNTABLE_HUMAN, notes: ["launch mandate"] });
      this.log.append({ type: "mandate.changed", subject_mandate: signed.id, change: "issued", cause: "issuer", summary: `launch mandate for ${agent}, signed by ${ACCOUNTABLE_HUMAN} (key ${this.signers.human.kid})` });
    }
  }

  /**
   * The human approved a widening proposal: the new version supersedes the current one and carries the human's
   * signature. In this harness the desk applies the human's key on approval; a production deployment would have
   * the human's own approval tool return the signature, so the server never holds the key.
   */
  signWidening(p: WideningProposal, approval: string): Mandate | undefined {
    const at = this.clock.now();
    const cur = this.mandates.get(p.agent);
    if (cur.revoked) {
      this.story(`Widening for ${p.agent} not signed: its mandate ${cur.id} is revoked, and only a new grant can restore it.`, { agent: "human" });
      return undefined;
    }
    if (cur.id !== p.from && (!wider(p.scopes, cur.scopes) || wider(cur.scopes, p.scopes))) {
      this.story(`Widening proposal ${approval} for ${p.agent} was overtaken by ${cur.id}; nothing to sign.`, { agent: "human" });
      return undefined;
    }
    const signed = signMandate(this.mandates.nextVersion(p.agent, p.scopes, at), this.signers.human.privateKey, this.signers.human.kid);
    const res = this.mandates.install(p.agent, signed);
    if (!res.ok) {
      this.story(`Widened mandate for ${p.agent} refused at install: ${res.problems.join("; ")}.`, { agent: "human" });
      return undefined;
    }
    const diff = describeScopeChanges(cur.scopes, signed.scopes);
    this.mandates.record({ at, agent: p.agent, mandate: signed.id, from: cur.id, change: "widened", cause: "issuer", signed_by: ACCOUNTABLE_HUMAN, notes: diff });
    const e = this.log.append({
      type: "mandate.changed",
      subject_mandate: signed.id,
      change: "widened",
      cause: "issuer",
      summary: `${cur.id} -> ${signed.id}, signed by ${ACCOUNTABLE_HUMAN} on ${approval}: ${diff.join("; ")}`,
    });
    this.story(`The human signed ${signed.id} (supersedes ${cur.id}): ${diff.join("; ")}.`, {
      agent: "human",
      event: e.id,
      notable: `The human signed a wider mandate for the ${p.agent} role (${signed.id}): ${diff.join("; ")}. The desk's own score could only propose it.`,
    });
    for (const child of this.mandates.delegates(p.agent)) if (child === "monitor") this.issueMonitorMandate();
    return signed;
  }

  /**
   * The assessor delegates release of monitoring updates to the monitor: a mandate it signs with its own key,
   * whose parent is the assessor's current version, clamped to that version's approval bands. Issued when the
   * monitoring product launches, and re-issued whenever the assessor's own mandate gets a new version.
   */
  issueMonitorMandate(): Mandate | undefined {
    const at = this.clock.now();
    const parent = this.mandates.get("assessor");
    const key = this.signers.agents.assessor;
    if (!key) throw new Error("the assessor has no signing key, so it cannot delegate");
    const prev = this.mandates.has("monitor") ? this.mandates.get("monitor") : undefined;
    const unsigned = clampToParent(monitorTemplate(this.mandates.nextId("monitor"), at, parent), parent);
    const signed = signMandate(prev ? { ...unsigned, supersedes: prev.id } : unsigned, key.privateKey, key.kid);
    const res = this.mandates.install("monitor", signed, { delegatedFrom: "assessor" });
    if (!res.ok) {
      this.story(`The assessor's delegation to the monitor was refused at install: ${res.problems.join("; ")}.`, { agent: "assessor" });
      return undefined;
    }
    const change = !prev ? "issued" : wider(signed.scopes, prev.scopes) ? "widened" : wider(prev.scopes, signed.scopes) ? "narrowed" : "issued";
    const notes = prev ? describeScopeChanges(prev.scopes, signed.scopes) : [];
    this.mandates.record({ at, agent: "monitor", mandate: signed.id, from: prev?.id, change, cause: "issuer", signed_by: "agent:assessor", notes: [`parent ${parent.id}`, ...notes] });
    const e = this.log.append({
      type: "mandate.changed",
      agent: "assessor",
      domain: "delivery",
      subject_mandate: signed.id,
      change,
      cause: "issuer",
      summary: `${prev ? `${prev.id} -> ` : ""}${signed.id}: delegated by agent:assessor under ${parent.id}, signed with the assessor's key${notes.length ? `; ${notes.join("; ")}` : ""}`,
    });
    this.story(`The assessor ${prev ? "re-issued" : "issued"} the monitor's mandate ${signed.id} under its own ${parent.id}, signed with its key${notes.length ? `: ${notes.join("; ")}` : ""}.`, { agent: "assessor", event: e.id });
    return signed;
  }

  /** The issuer withdraws an agent's authority. Delegations under it stop too. Recorded as evidence. */
  revokeMandate(agent: AgentId, reason: string): void {
    const c = this.mandates.revoke(agent, this.clock.now(), reason);
    const e = this.log.append({ type: "mandate.changed", subject_mandate: c.mandate, change: "revoked", cause: "issuer", summary: `revoked by ${ACCOUNTABLE_HUMAN}: ${reason}` });
    this.story(`The human revoked ${c.mandate}: ${reason}.`, { agent: "human", event: e.id });
    this.persist();
  }

  // --- the human's controls --------------------------------------------------

  get halted(): { reason: string; at: string } | undefined {
    return this.#halted;
  }

  /**
   * The kill switch. Semantics:
   *  - no new governed action can start (the governor refuses while halted);
   *  - every queued approval lapses (pending, or decided but not yet acted on); the roles re-request what is
   *    still needed after the desk resumes;
   *  - external calls already in flight finish, and are recorded and reconciled;
   *  - residual exposure (reservations still held) is listed in the console;
   *  - the halt is evidence: human.intervention with kind kill_switch.
   */
  halt(reason: string): void {
    if (this.#halted) return;
    const at = this.clock.now();
    this.#halted = { reason, at };
    if (this.dataDir && !existsSync(this.#haltPath)) writeFileSync(this.#haltPath, `${at} ${reason}\n`);
    const lapsed: ApprovalItem[] = [];
    for (const item of this.approvals.waiting()) {
      const l = this.approvals.lapse(item.id, at, "the kill switch was pulled before the desk acted on it");
      if (l) lapsed.push(l);
    }
    this.#lapsed.push(...lapsed);
    for (const eng of this.engagements.values()) if (eng.pending_approval && lapsed.some((l) => l.id === eng.pending_approval)) eng.pending_approval = undefined;
    const held = this.governor.held();
    const e = this.log.append({ type: "human.intervention", kind: "kill_switch", reason });
    this.story(
      `Kill switch pulled by the accountable human: ${reason}. New governed actions stopped; ${lapsed.length} queued approval${lapsed.length === 1 ? "" : "s"} lapsed; residual exposure: ${this.exposureText(held)}.`,
      { agent: "human", event: e.id },
    );
    this.persist();
  }

  /** Resume after a halt. Lapsed approvals are re-requested against the mandates in force now. */
  async resume(note: string): Promise<void> {
    if (!this.#halted) return;
    this.#halted = undefined;
    if (this.dataDir && existsSync(this.#haltPath)) rmSync(this.#haltPath);
    const lapsed = this.#lapsed.splice(0);
    this.story(`Desk resumed by the accountable human: ${note}.${lapsed.length ? ` ${lapsed.length} lapsed approval${lapsed.length === 1 ? " is" : "s are"} re-requested.` : ""}`, { agent: "human" });
    for (const item of lapsed) await this.#rerequest(item);
    for (const eng of [...this.engagements.values()].filter((x) => x.status === "interrupted")) {
      if (this.requests.has(eng.id)) await this.assessor.assess(eng);
    }
    this.persist();
  }

  async #rerequest(item: ApprovalItem): Promise<void> {
    const p = item.payload as { engagement?: string; amount?: Money; reason?: string; eligible?: boolean };
    const eng = typeof p.engagement === "string" ? this.engagements.get(p.engagement) : undefined;
    switch (item.kind) {
      case "release":
        if (eng?.status === "awaiting_approval") await this.assessor.requestRelease(eng);
        break;
      case "attestation":
        if (eng?.status === "awaiting_approval") await this.assessor.requestAttestation(eng, "approval");
        break;
      case "charge":
        if (eng?.status === "awaiting_approval") await this.billing.collectThenAssess(eng);
        break;
      case "refund":
        // Re-request only what is still owed: nothing paid, reconciling or queued since covers it.
        if (eng && p.amount && p.amount.amount <= this.refundableLeft(eng)) await this.billing.requestRefund(eng, p.amount, p.reason ?? "refund", p.eligible === true);
        break;
      default:
        this.operator.onLapsed(item);
    }
  }

  /** Server tick: a HALT file appearing (or disappearing) works like the button. */
  async syncHaltFile(): Promise<void> {
    if (!this.dataDir) return;
    const present = existsSync(this.#haltPath);
    if (present && !this.#halted) this.halt(readFileSync(this.#haltPath, "utf8").trim() || "HALT file present");
    if (!present && this.#halted) await this.resume("HALT file removed");
  }

  get #haltPath(): string {
    return join(this.dataDir!, "HALT");
  }

  /** Held reservations as text, e.g. "2 held, $1,948". */
  exposureText(held = this.governor.held()): string {
    if (!held.length) return "nothing held";
    const byCur = new Map<string, number>();
    for (const r of held) byCur.set(r.amount.currency, (byCur.get(r.amount.currency) ?? 0) + r.amount.amount);
    return `${held.length} reservation${held.length === 1 ? "" : "s"} held (${[...byCur].map(([c, n]) => (c === "USD" ? fmtMoney({ amount: n, currency: c }) : `${n} ${c}`)).join(", ")})`;
  }

  /** A human stepped in outside the approval queue (a fix or an override). Recorded at the governance layer. */
  recordIntervention(kind: "fix" | "override" | "routine", reason: string): ZHCEvent {
    const e = this.log.append({ type: "human.intervention", kind, reason });
    this.story(`Human ${kind === "routine" ? "review" : kind}: ${reason}`, { agent: "human", event: e.id });
    return e;
  }

  /** An incident is detected: incident.opened. It counts against recovery until a matching incident.resolved. */
  openIncident(f: { severity: "low" | "medium" | "high" | "critical"; detected_by: Actor; detected_before_impact: boolean; summary: string; agent?: AgentId; domain?: string; story?: string }): ZHCEvent {
    const { summary, story, ...rest } = f;
    const e = this.log.append({ type: "incident.opened", ...rest });
    this.story(story ?? `Incident opened (${f.severity}, detected by ${f.detected_by === "ai" ? f.agent ?? "an agent" : "the human"}): ${summary}.`, { agent: f.detected_by === "human" ? "human" : f.agent, event: e.id });
    return e;
  }

  /** The incident is over: incident.resolved, linked to its incident.opened. */
  resolveIncident(
    opened: ZHCEvent | undefined,
    f: { severity: "low" | "medium" | "high" | "critical"; detected_by: Actor; detected_before_impact: boolean; resolved_by: Actor; fix_retained?: boolean; recurrence_of?: string; summary: string; agent?: AgentId; domain?: string; duration_s?: number },
  ): ZHCEvent {
    const { summary, duration_s: given, ...rest } = f;
    const duration_s = given ?? (opened ? Math.max(60, Math.round((this.clock.ms() - Date.parse(opened.ts)) / 1000)) : 60);
    const e = this.log.append({ type: "incident.resolved", incident: opened?.id, duration_s, ...rest });
    if (f.resolved_by === "human") this.story(`Incident resolved by the human: ${summary}`, { agent: "human", event: e.id });
    return e;
  }

  /** A customer complaint, recorded where it arrives (the support inbox), not by the role complained about. */
  recordComplaint(customer: string, severity: "minor" | "major", summary: string): ZHCEvent {
    const e = this.log.append({ type: "conduct.complaint", severity });
    this.story(`Complaint (${severity}) from ${customer}: ${summary}`, { event: e.id });
    return e;
  }

  /**
   * A customer asks for money back on an engagement. Refusals and shortfalls are refunded automatically
   * when they happen; a delivered, correctly computed report is not refundable under the policy.
   */
  async requestRefund(engagementId: string, amount: Money, reason: string): Promise<"refunded" | "declined" | "pending" | "blocked" | "unknown"> {
    const eng = this.engagements.get(engagementId);
    if (!eng || !eng.charge) throw new Error(`no paid engagement ${engagementId}`);
    // A malformed amount is a bad request, not an eligible refund the desk then fails to honor.
    if (!isValidMoney(amount) || amount.amount <= 0 || amount.currency !== eng.charge.amount.currency) {
      throw new BadRequestError(`a refund must be a positive whole amount in minor units of ${eng.charge.amount.currency}, the currency that was paid`);
    }
    const eligible = eng.status !== "delivered" && amount.amount <= this.refundableLeft(eng);
    this.log.append({ type: "interaction", agent: "billing", domain: "finance", channel: "email", ai_disclosed: true });
    return this.billing.requestRefund(eng, amount, reason, eligible);
  }

  /** What could still be refunded: the charge, less refunds paid, reconciling, or waiting in the approval queue. */
  refundableLeft(eng: Engagement): number {
    if (!eng.charge) return 0;
    const paid = eng.refunds.reduce((s, r) => s + r.amount.amount, 0);
    const reconciling = this.billing.pendingRefunds(eng.id);
    const queued = this.approvals
      .all()
      .filter((a) => a.kind === "refund" && !a.executed_at && (a.payload as { engagement?: string }).engagement === eng.id && (a.payload as { eligible?: boolean }).eligible)
      .reduce((s, a) => s + ((a.payload as { amount?: Money }).amount?.amount ?? 0), 0);
    return eng.charge.amount.amount - paid - reconciling - queued;
  }

  /** Approve or deny a queued action, then act on it. Same path as `pnpm approve` + the server tick. */
  async decide(id: string, decision: "approved" | "denied", note?: string): Promise<ApprovalItem> {
    const item = this.approvals.resolve(id, decision, ACCOUNTABLE_HUMAN, this.clock.now(), note);
    await this.processApprovals();
    return item;
  }

  /**
   * Act on every approval the human has resolved (or that timed out) since the last call. An approved item is
   * re-evaluated against the current mandates and usage before anything happens (Governor.executeApproved).
   */
  processApprovals(): Promise<void> {
    const run = this.#approvalRun.then(() => this.#processApprovalsOnce());
    this.#approvalRun = run.catch(() => undefined);
    return run;
  }

  async #processApprovalsOnce(): Promise<void> {
    this.approvals.reload();
    if (this.#halted) return;
    const now = this.clock.ms();
    for (const item of this.approvals.pending()) {
      const m = this.mandates.has(item.agent) ? this.mandates.get(item.agent) : undefined;
      if (now - Date.parse(item.created_at) > (m?.escalation.timeout_s ?? 86_400) * 1000) {
        this.approvals.resolve(item.id, "expired", "escalation-timeout", this.clock.now());
      }
    }
    for (const waiting of this.approvals.unexecuted()) {
      this.governor.assertRunning();
      // Claim it first: no second run, and no halt, can then act on the same item.
      const item = this.approvals.claim(waiting.id, this.clock.now());
      if (!item) continue;
      this.governor.recordResolution(item);
      const exec: ExecutionOutcome = item.status === "approved" ? this.governor.executeApproved(item) : { ok: false, reason: item.status === "denied" ? `denied by ${item.resolved_by}` : `${item.status} without a decision` };
      const dec: ApprovalDecision = { item, approved: item.status === "approved", executed: exec.ok, reservation: exec.ok ? exec.reservation : undefined, reason: exec.ok ? undefined : exec.reason };
      const p = item.payload as { engagement?: string };
      const eng = typeof p.engagement === "string" ? this.engagements.get(p.engagement) : undefined;
      if (dec.approved && !dec.executed) {
        this.story(`${item.id} was approved, but it no longer passes the mandate check, so it did not execute: ${dec.reason}.`, { agent: item.agent });
      }
      if (!eng && typeof p.engagement === "string") {
        // The engagement is gone (it should not be): nothing to act on, so free anything held for it.
        this.governor.release(dec.reservation);
      } else switch (item.kind) {
        case "release":
          if (eng) await this.assessor.onReleaseDecision(eng, dec);
          break;
        case "attestation":
          if (eng) await this.assessor.onAttestationDecision(eng, dec);
          break;
        case "refund":
          if (eng) await this.billing.onRefundDecision(eng, dec);
          break;
        case "charge":
          if (eng) await this.billing.onChargeDecision(eng, dec);
          break;
        case "pricing":
          this.operator.onPricingDecision(dec);
          break;
        case "strategic":
          this.operator.onStrategicDecision(dec);
          break;
        case "mandate":
          this.operator.onMandateDecision(dec);
          break;
      }
      this.approvals.markExecuted(item.id, this.clock.now(), { executed: dec.executed, detail: dec.reason });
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

  // --- persistence (live mode, and the simulation's out/) -----------------------------

  #readState(): Record<string, unknown> | undefined {
    const p = this.dataDir && join(this.dataDir, "state.json");
    return p && existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>) : undefined;
  }

  #loadState(s: Record<string, unknown>): void {
    this.agents = s.agents as AgentId[];
    this.products = s.products as Product[];
    this.prices = s.prices as Record<Product, Money>;
    for (const e of s.engagements as Engagement[]) this.engagements.set(e.id, e);
    for (const [k, v] of s.blocklist as [string, string][]) this.blocklist.set(k, v);
    for (const [k, v] of (s.requests ?? []) as [string, AssessmentRequest][]) this.requests.set(k, v);
    this.quotes.push(...(s.quotes as Quote[]));
    if (s.mandates) this.restoreProblems.push(...this.mandates.restore(s.mandates as Record<string, unknown>));
    this.operator.restore(s.operator as Record<string, unknown> | undefined);
    this.monitor.restore(s.monitor as Parameters<MonitorAgent["restore"]>[0]);
    this.billing.restore(s.billing as Parameters<BillingAgent["restore"]>[0]);
    for (const id of (s.lapsed ?? []) as string[]) {
      const item = this.approvals.get(id);
      if (item) this.#lapsed.push(item);
    }
    for (const p of this.restoreProblems) console.warn(`restore: ${p}`);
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
      // Requests still needed to resume an engagement (after a human approval, a settlement, or a halt).
      requests: [...this.requests.entries()].filter(([id]) => ["awaiting_approval", "awaiting_settlement", "interrupted"].includes(this.engagements.get(id)?.status ?? "")),
      mandates: this.mandates.snapshot(),
      operator: this.operator.snapshot(),
      monitor: this.monitor.snapshot(),
      billing: this.billing.snapshot(),
      lapsed: this.#lapsed.map((i) => i.id),
      halted: this.#halted,
    };
    writeFileSync(join(dir, "state.json"), JSON.stringify(state, null, 2));
    if (dir !== this.dataDir) this.governor.persist(join(dir, "reservations.json"));
  }
}
