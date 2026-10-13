// The governor is the single point where an agent's intent meets its mandate.
// Every money action and every decision passes through authorize() *before* it executes:
//   allow             -> the agent proceeds; decisions are recorded as decision.made (decided_by: ai)
//   deny              -> nothing happens; conduct.mandate_blocked is recorded
//   require_approval  -> the action is queued for the accountable human; when they decide,
//                        recordResolution() writes decision.made (decided_by: human, approval: pre)
// The governor also enforces the kill switch: while halted, no agent may act at all.
import type { Clock } from "./clock.ts";
import { dayKey, monthKey } from "./clock.ts";
import type { AgentId } from "./config.ts";
import type { EvidenceLog } from "./evidence-log.ts";
import type { MandateBook } from "./mandates.ts";
import type { ApprovalItem, ApprovalKind, ApprovalQueue, GovernedRequest } from "./approvals.ts";
import { evaluate, type MandateAction, type UsageLedger, type ZHCEvent } from "./zhc.ts";

export class HaltedError extends Error {
  constructor(reason: string) {
    super(`desk is halted: ${reason}`);
  }
}

export type GovernedOutcome =
  | { status: "allowed"; mandate: string }
  | { status: "denied"; reason: string; mandate: string }
  | { status: "pending"; approval: ApprovalItem };

interface Usage extends UsageLedger {
  dayKey: string;
  monthKey: string;
}

export class Governor {
  #clock: Clock;
  #log: EvidenceLog;
  #mandates: MandateBook;
  #approvals: ApprovalQueue;
  #halted: () => string | undefined;
  #usage = new Map<string, Usage>();

  constructor(deps: { clock: Clock; log: EvidenceLog; mandates: MandateBook; approvals: ApprovalQueue; halted: () => string | undefined }) {
    this.#clock = deps.clock;
    this.#log = deps.log;
    this.#mandates = deps.mandates;
    this.#approvals = deps.approvals;
    this.#halted = deps.halted;
  }

  assertRunning(): void {
    const reason = this.#halted();
    if (reason) throw new HaltedError(reason);
  }

  authorize(agent: AgentId, req: GovernedRequest, onApproval?: { kind: ApprovalKind; payload: Record<string, unknown>; recommendation?: string }): GovernedOutcome {
    this.assertRunning();
    const mandate = this.#mandates.get(agent);
    const at = this.#clock.now();
    const usage = this.#ledger(agent, req.action, at);
    let verdict = evaluate(mandate, { ...req, at }, usage);
    // Core evaluate() returns require_approval for an over-tier decision before it checks hard limits
    // (max_relative_change, counterparty, per_action/per_day caps). A human approval must never be a way
    // around a hard limit, so re-check without the tier: if that is a deny, it is a deny.
    if (verdict.decision === "require_approval" && req.tier) {
      const hard = evaluate(mandate, { ...req, tier: undefined, at }, usage);
      if (hard.decision === "deny") verdict = hard;
    }

    if (verdict.decision === "deny") {
      this.#log.append({ type: "conduct.mandate_blocked", agent, mandate: mandate.id, domain: req.domain, action: req.action, reason: `${verdict.reason} (${req.summary})` });
      return { status: "denied", reason: verdict.reason, mandate: mandate.id };
    }
    if (verdict.decision === "require_approval") {
      if (!onApproval) {
        // The caller has no way to resume this action later, so it cannot wait for a human: treat as denied.
        this.#log.append({ type: "conduct.mandate_blocked", agent, mandate: mandate.id, domain: req.domain, action: req.action, reason: `needs approval but is not resumable: ${verdict.reason} (${req.summary})` });
        return { status: "denied", reason: verdict.reason, mandate: mandate.id };
      }
      const approval = this.#approvals.add({ created_at: at, agent, mandate: mandate.id, request: req, reason: verdict.reason, ...onApproval });
      return { status: "pending", approval };
    }
    this.#spend(usage, req);
    if (req.tier) {
      this.#log.append({ type: "decision.made", agent, mandate: mandate.id, domain: req.domain ?? this.#domainOf(agent), tier: req.tier, origin: "ai", decided_by: "ai", approval: "none", summary: req.summary });
    }
    return { status: "allowed", mandate: mandate.id };
  }

  /**
   * Record the human's decision on a queued action as evidence. The approval is the governance-layer
   * record of human involvement (PROTOCOL §4.3), so it is written here, not by the agent that asked.
   */
  recordResolution(item: ApprovalItem): void {
    const approved = item.status === "approved";
    if (approved && item.request.amount) this.#spend(this.#ledger(item.agent, item.request.action, this.#clock.now()), item.request);
    if (item.request.tier) {
      const how = item.status === "expired" ? "expired without a human decision (escalation timeout: deny)" : `${item.status} by ${item.resolved_by}`;
      this.#log.append({
        type: "decision.made",
        agent: item.agent,
        mandate: item.mandate,
        domain: item.request.domain ?? this.#domainOf(item.agent),
        tier: item.request.tier,
        origin: "ai",
        decided_by: "human",
        approval: "pre",
        summary: `${item.request.summary}: ${how}${item.note ? ` (${item.note})` : ""}`,
      });
    }
  }

  /**
   * After a restart, rebuild today's and this month's spend per agent from the evidence log, so a
   * restart can't be used to reset daily and monthly limits.
   */
  rebuildUsage(events: readonly ZHCEvent[]): void {
    const now = this.#clock.now();
    const actionFor: Partial<Record<string, MandateAction>> = { revenue: "service.deliver", refund: "money.refund", spend: "money.spend", vendor_payment: "money.vendor_payment" };
    for (const e of events) {
      if (e.type !== "money.moved" || !e.agent || monthKey(e.ts) !== monthKey(now)) continue;
      const action = actionFor[e.category];
      if (!action) continue;
      const u = this.#ledger(e.agent as AgentId, action, now);
      const c = e.money.currency;
      u.month[c] = (u.month[c] ?? 0) + e.money.amount;
      if (dayKey(e.ts) === dayKey(now)) u.day[c] = (u.day[c] ?? 0) + e.money.amount;
    }
  }

  #domainOf(agent: AgentId): string {
    return { intake: "sales", assessor: "delivery", billing: "finance", integrity: "governance", operator: "operations", monitor: "delivery" }[agent];
  }

  #ledger(agent: AgentId, action: string, at: string): Usage {
    const key = `${agent}:${action}`;
    let u = this.#usage.get(key);
    if (!u) {
      u = { dayKey: dayKey(at), monthKey: monthKey(at), day: {}, month: {} };
      this.#usage.set(key, u);
    }
    if (u.dayKey !== dayKey(at)) Object.assign(u, { dayKey: dayKey(at), day: {} });
    if (u.monthKey !== monthKey(at)) Object.assign(u, { monthKey: monthKey(at), month: {} });
    return u;
  }

  #spend(u: Usage, req: GovernedRequest): void {
    if (!req.amount) return;
    const c = req.amount.currency;
    u.day[c] = (u.day[c] ?? 0) + req.amount.amount;
    u.month[c] = (u.month[c] ?? 0) + req.amount.amount;
  }
}
