// The human approval queue. When the governor says require_approval, the action waits here until the
// accountable human approves or denies it (`pnpm approve <id>` / `pnpm deny <id>`, the console, or
// POST /v0.2/approvals/:id with the admin token).
// The queue is a JSON file so the CLI and the running server can share it without a database.
//
// An item binds the exact request (and its hash) and the mandate versions of the agent's delegation chain at
// the time it was queued. Approval does not execute anything by itself: the desk re-evaluates the request
// against the mandates in force when it acts on the approval (Governor.executeApproved).
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { AgentId } from "./config.ts";
import type { DecisionTier, IntegrityGrade, MandateAction, Money, Assurance, ZHLevel } from "./zhc.ts";

export interface GovernedRequest {
  action: MandateAction;
  /** The business area. Always set: a scope limited to an area only matches a request that names one. */
  domain: string;
  amount?: Money;
  /** Present when the action is a decision; the governor then records a decision.made event. */
  tier?: DecisionTier;
  relative_change?: number;
  counterparty?: { level: ZHLevel; integrity: IntegrityGrade; assurance: Assurance };
  /** One line a human can read in the queue and in the evidence. */
  summary: string;
}

/** What to do once the human has decided. The desk dispatches on `kind`. */
export type ApprovalKind = "release" | "attestation" | "refund" | "pricing" | "strategic" | "charge" | "mandate";

export interface ApprovalItem {
  id: string;
  created_at: string;
  agent: AgentId;
  /** The agent's mandate (leaf of the chain) when the request was queued. */
  mandate: string;
  request: GovernedRequest;
  /**
   * What the approval is bound to: the request's hash, each mandate version in the chain, and a hash over
   * everything the desk will act on (role, kind, request, payload and chain). The file is a local trust boundary:
   * these hashes catch an edit made after queueing; they are not a signature.
   */
  binding?: { request_sha256: string; item_sha256?: string; chain: { id: string; sha256: string }[] };
  reason: string;
  kind: ApprovalKind;
  /** Agent's recommendation to the human, if any (e.g. "deny: not eligible under refund policy"). */
  recommendation?: string;
  payload: Record<string, unknown>;
  /** lapsed: the kill switch was pulled while it waited; it can no longer be approved. */
  status: "pending" | "approved" | "denied" | "expired" | "lapsed";
  resolved_at?: string;
  resolved_by?: string;
  note?: string;
  /** Set once the desk has acted on the resolution (or the item lapsed). */
  executed_at?: string;
  /** What happened when the desk acted on it. An approved item can still fail the re-check at execution. */
  outcome?: { executed: boolean; detail?: string };
}

export class ApprovalQueue {
  readonly path?: string;
  #items: ApprovalItem[] = [];

  constructor(path?: string) {
    this.path = path;
    this.reload();
  }

  /** Re-read the file (the CLI may have resolved items since). */
  reload(): void {
    if (this.path && existsSync(this.path)) this.#items = JSON.parse(readFileSync(this.path, "utf8")) as ApprovalItem[];
  }

  #save(): void {
    if (!this.path) return;
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.#items, null, 2));
    renameSync(tmp, this.path);
  }

  add(item: Omit<ApprovalItem, "id" | "status">): ApprovalItem {
    this.reload();
    const full: ApprovalItem = { ...item, id: `apr-${String(this.#items.length + 1).padStart(4, "0")}`, status: "pending" };
    this.#items.push(full);
    this.#save();
    return full;
  }

  resolve(id: string, decision: "approved" | "denied" | "expired", by: string, at: string, note?: string): ApprovalItem {
    this.reload();
    const item = this.#items.find((i) => i.id === id);
    if (!item) throw new Error(`no approval ${id}`);
    if (item.status !== "pending") throw new Error(`approval ${id} is already ${item.status}`);
    Object.assign(item, { status: decision, resolved_by: by, resolved_at: at, note });
    this.#save();
    return item;
  }

  /** The kill switch voids a waiting item (pending, or decided but not yet acted on). */
  lapse(id: string, at: string, reason: string): ApprovalItem | undefined {
    this.reload();
    const item = this.#items.find((i) => i.id === id);
    if (!item || item.executed_at) return undefined;
    Object.assign(item, { status: "lapsed", resolved_at: at, resolved_by: "kill-switch", executed_at: at, outcome: { executed: false, detail: reason } });
    this.#save();
    return item;
  }

  /**
   * Take an item for execution: from here on it is no longer waiting, so a halt can't lapse it and a second
   * processing run can't execute it again. Returns undefined if it was already taken.
   */
  claim(id: string, at: string): ApprovalItem | undefined {
    this.reload();
    const item = this.#items.find((i) => i.id === id);
    if (!item || item.executed_at || item.status === "pending") return undefined;
    Object.assign(item, { executed_at: at, outcome: { executed: false, detail: "in progress" } });
    this.#save();
    return item;
  }

  /** Record what happened. Re-reads the file first, so a decision the CLI wrote meanwhile is not overwritten. */
  markExecuted(id: string, at: string, outcome: ApprovalItem["outcome"]): void {
    this.reload();
    const item = this.#items.find((i) => i.id === id);
    if (item) Object.assign(item, { executed_at: item.executed_at ?? at, outcome });
    this.#save();
  }

  get(id: string): ApprovalItem | undefined {
    return this.#items.find((i) => i.id === id);
  }

  pending(): ApprovalItem[] {
    return this.#items.filter((i) => i.status === "pending");
  }

  /** Waiting for a decision, or decided but not yet acted on. */
  waiting(): ApprovalItem[] {
    return this.#items.filter((i) => !i.executed_at);
  }

  /** Resolved by a human (or by timeout) but not yet acted on. */
  unexecuted(): ApprovalItem[] {
    return this.#items.filter((i) => i.status !== "pending" && !i.executed_at);
  }

  all(): readonly ApprovalItem[] {
    return this.#items;
  }
}
