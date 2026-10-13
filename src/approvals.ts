// The human approval queue. When evaluate() says require_approval, the action waits here until the
// accountable human approves or denies it (`pnpm approve <id>` / `pnpm deny <id>`, or the console).
// The queue is a JSON file so the CLI and the running server can share it without a database.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { AgentId } from "./config.ts";
import type { DecisionTier, IntegrityGrade, MandateAction, Money, Assurance, ZHLevel } from "./zhc.ts";

export interface GovernedRequest {
  action: MandateAction;
  domain?: string;
  amount?: Money;
  /** Present when the action is a decision; the governor then records a decision.made event. */
  tier?: DecisionTier;
  relative_change?: number;
  counterparty?: { level: ZHLevel; integrity: IntegrityGrade; assurance: Assurance };
  /** One line a human can read in the queue and in the evidence. */
  summary: string;
}

/** What to do once the human has decided. The desk dispatches on `kind`. */
export type ApprovalKind = "release" | "attestation" | "refund" | "pricing" | "strategic" | "charge";

export interface ApprovalItem {
  id: string;
  created_at: string;
  agent: AgentId;
  mandate: string;
  request: GovernedRequest;
  reason: string;
  kind: ApprovalKind;
  /** Agent's recommendation to the human, if any (e.g. "deny: not eligible under refund policy"). */
  recommendation?: string;
  payload: Record<string, unknown>;
  status: "pending" | "approved" | "denied" | "expired";
  resolved_at?: string;
  resolved_by?: string;
  note?: string;
  /** Set once the desk has acted on the resolution and recorded it as evidence. */
  executed_at?: string;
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

  markExecuted(id: string, at: string): void {
    const item = this.#items.find((i) => i.id === id);
    if (item) item.executed_at = at;
    this.#save();
  }

  get(id: string): ApprovalItem | undefined {
    return this.#items.find((i) => i.id === id);
  }

  pending(): ApprovalItem[] {
    return this.#items.filter((i) => i.status === "pending");
  }

  /** Resolved by a human (or by timeout) but not yet acted on. */
  unexecuted(): ApprovalItem[] {
    return this.#items.filter((i) => i.status !== "pending" && !i.executed_at);
  }

  all(): readonly ApprovalItem[] {
    return this.#items;
  }
}
