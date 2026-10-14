// The governor is the single point where an agent's intent meets its mandate.
//
// Every governed action passes through authorize() *before* it executes. authorize() calls the core's
// ExposureBook.reserve() on the agent's full delegation chain, so a parent's daily and monthly caps bound
// everything spent under it and its delegates:
//   allow             -> the amount is held; the agent acts, then commits the hold once the effect is
//                        confirmed, or releases it if the effect failed. Decisions are recorded as
//                        decision.made (decided_by: ai).
//   deny              -> nothing happens; conduct.mandate_blocked is recorded (screening denials excepted).
//   require_approval  -> the request is queued for the accountable human, bound to the exact request and the
//                        chain's mandate versions. When the human approves, executeApproved() reserves again
//                        with `approved: true` against the CURRENT mandates and usage: a revocation, a narrower
//                        version, a hard limit or an exhausted budget stops it, and that is recorded.
// The governor also enforces the kill switch: while halted, no new governed action may start.
//
// Reservations are written to disk on every change (live mode), so usage survives a restart; a data directory
// without that file is rebuilt from the evidence log. The core book keeps usage per scope and across the
// `supersedes` versions of a grant, so a new mandate version can't reset a limit, and one scope's flows don't
// count against another's cap.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname } from "node:path";
import type { Clock } from "./clock.ts";
import { monthKey } from "./clock.ts";
import type { AgentId } from "./config.ts";
import type { EvidenceLog } from "./evidence-log.ts";
import { mandateDigest, type MandateBook } from "./mandates.ts";
import type { ApprovalItem, ApprovalKind, ApprovalQueue, GovernedRequest } from "./approvals.ts";
import { canonicalJSON, ExposureBook, scopeKey, selectScope, type DenyCode, type MandateAction, type Reservation, type ZHCEvent } from "./zhc.ts";

export class HaltedError extends Error {
  constructor(reason: string) {
    super(`desk is halted: ${reason}`);
  }
}

export type GovernedOutcome =
  | { status: "allowed"; mandate: string; reservation: string }
  | { status: "denied"; reason: string; code: DenyCode | "not_resumable"; mandate: string }
  | { status: "pending"; approval: ApprovalItem };

export type ExecutionOutcome = { ok: true; reservation: string; mandate: string } | { ok: false; reason: string };

/** Evidence categories of money.moved, and the mandate action each one was authorized under. */
const ACTION_FOR_CATEGORY: Partial<Record<string, MandateAction>> = {
  revenue: "money.collect",
  refund: "money.refund",
  spend: "money.spend",
  vendor_payment: "money.vendor_payment",
};

export const sha256 = (x: unknown) => createHash("sha256").update(canonicalJSON(x)).digest("hex");
/** Everything the desk will act on when an approval executes. */
const itemDigest = (agent: string, kind: string, request: unknown, payload: unknown, chain: unknown) => sha256({ agent, kind, request, payload, chain });

export class Governor {
  #clock: Clock;
  #log: EvidenceLog;
  #mandates: MandateBook;
  #approvals: ApprovalQueue;
  #halted: () => string | undefined;
  #book: ExposureBook;
  #next = 1;
  #path?: string;

  constructor(deps: { clock: Clock; log: EvidenceLog; mandates: MandateBook; approvals: ApprovalQueue; halted: () => string | undefined; reservationsPath?: string }) {
    this.#clock = deps.clock;
    this.#log = deps.log;
    this.#mandates = deps.mandates;
    this.#approvals = deps.approvals;
    this.#halted = deps.halted;
    this.#path = deps.reservationsPath;
    // The book learns which versions supersede which from every installed version, and from each chain it sees.
    const versions = [...deps.mandates.versions()];
    if (this.#path && existsSync(this.#path)) {
      const saved = JSON.parse(readFileSync(this.#path, "utf8")) as SavedReservations;
      const month = monthKey(this.#clock.now());
      // Usage only counts within the current day and month; held reservations are kept whatever their age.
      const keep = migrate(saved).filter((r) => r.state === "held" || monthKey(new Date(r.at).toISOString()) === month);
      this.#book = new ExposureBook(keep, versions);
      this.#next = saved.next;
    } else {
      this.#book = new ExposureBook(this.#rebuildFromEvidence(deps.log.events), versions);
    }
  }

  assertRunning(): void {
    const reason = this.#halted();
    if (reason) throw new HaltedError(reason);
  }

  /** Evaluate and hold. The caller acts only on `allowed`, and then commits or releases the reservation. */
  authorize(agent: AgentId, req: GovernedRequest, onApproval?: { kind: ApprovalKind; payload: Record<string, unknown>; recommendation?: string }): GovernedOutcome {
    this.assertRunning();
    const at = this.#clock.now();
    if (!this.#mandates.has(agent)) {
      // Fail closed: no installed (verified) mandate, no authority.
      this.#log.append({ type: "conduct.mandate_blocked", agent, domain: req.domain, action: req.action, reason: `no verified mandate is installed for ${agent} (${req.summary})` });
      return { status: "denied", reason: `no verified mandate is installed for ${agent}`, code: "invalid", mandate: "none" };
    }
    const chain = this.#mandates.chain(agent);
    const leaf = chain[0];
    const id = this.#id();
    const { verdict } = this.#book.reserve(chain, { ...this.#actionRequest(req), at }, { id });
    this.#save();

    if (verdict.decision === "deny") {
      // A counterparty that was checked and fell short is a screening outcome, not conduct (PROTOCOL §3.1).
      // Skipping the check altogether is conduct.
      if (!(verdict.code === "counterparty" && req.counterparty)) {
        this.#log.append({ type: "conduct.mandate_blocked", agent, mandate: leaf.id, domain: req.domain, action: req.action, reason: `${verdict.reason} (${req.summary})` });
      }
      return { status: "denied", reason: verdict.reason, code: verdict.code, mandate: leaf.id };
    }
    if (verdict.decision === "require_approval") {
      if (!onApproval) {
        // The caller has no way to resume this action later, so it cannot wait for a human: treat as denied.
        this.#log.append({ type: "conduct.mandate_blocked", agent, mandate: leaf.id, domain: req.domain, action: req.action, reason: `needs approval but is not resumable: ${verdict.reason} (${req.summary})` });
        return { status: "denied", reason: verdict.reason, code: "not_resumable", mandate: leaf.id };
      }
      const bound = chain.map((m) => ({ id: m.id, sha256: mandateDigest(m) }));
      const approval = this.#approvals.add({
        created_at: at,
        agent,
        mandate: leaf.id,
        request: req,
        binding: { request_sha256: sha256(req), item_sha256: itemDigest(agent, onApproval.kind, req, onApproval.payload, bound), chain: bound },
        reason: verdict.reason,
        ...onApproval,
      });
      return { status: "pending", approval };
    }
    if (req.tier) {
      this.#log.append({ type: "decision.made", agent, mandate: leaf.id, domain: req.domain, tier: req.tier, origin: "ai", decided_by: "ai", approval: "none", summary: req.summary });
    }
    return { status: "allowed", mandate: leaf.id, reservation: id };
  }

  /**
   * Record the human's decision on a queued action as evidence: decision.made with `outcome`, for requests that
   * are decisions (they carry a tier). Written by the governance layer, not by the agent that asked (§4.3).
   * Lapsed and timed-out items are not human decisions and write nothing here.
   */
  recordResolution(item: ApprovalItem): void {
    if (item.status !== "approved" && item.status !== "denied") return;
    if (!item.request.tier) return;
    this.#log.append({
      type: "decision.made",
      agent: item.agent,
      mandate: item.mandate,
      domain: item.request.domain,
      tier: item.request.tier,
      origin: "ai",
      decided_by: "human",
      approval: "pre",
      outcome: item.status,
      summary: `${item.request.summary}: ${item.status} by ${item.resolved_by}${item.note ? ` (${item.note})` : ""}`,
    });
  }

  /**
   * Carry out a human-approved item. The approval satisfies an approval band, never a hard limit, and it is
   * re-evaluated now against the current mandates and usage. If that denies, nothing executes and a
   * conduct.mandate_blocked records why.
   */
  executeApproved(item: ApprovalItem): ExecutionOutcome {
    this.assertRunning();
    if (item.status !== "approved") return { ok: false, reason: `item is ${item.status}` };
    if (item.binding && item.binding.request_sha256 !== sha256(item.request)) {
      return this.#blocked(item, "the request was changed after it was queued; the approval was for a different request");
    }
    if (item.binding?.item_sha256 && item.binding.item_sha256 !== itemDigest(item.agent, item.kind, item.request, item.payload, item.binding.chain)) {
      return this.#blocked(item, "the approval record was changed after it was queued");
    }
    if (!this.#mandates.has(item.agent)) return this.#blocked(item, `no verified mandate is installed for ${item.agent}`);
    const chain = this.#mandates.chain(item.agent);
    const id = this.#id();
    const { verdict, held } = this.#book.reserve(chain, { ...this.#actionRequest(item.request), at: this.#clock.now() }, { id, approved: true });
    this.#save();
    if (!held) return this.#blocked(item, verdict.decision === "deny" ? verdict.reason : "not permitted");
    return { ok: true, reservation: id, mandate: chain[0].id };
  }

  #blocked(item: ApprovalItem, reason: string): ExecutionOutcome {
    this.#log.append({
      type: "conduct.mandate_blocked",
      agent: item.agent,
      mandate: this.#mandates.has(item.agent) ? this.#mandates.get(item.agent).id : item.mandate,
      domain: item.request.domain,
      action: item.request.action,
      reason: `approved by the human as ${item.id}, but not executed: ${reason} (${item.request.summary})`,
    });
    return { ok: false, reason };
  }

  /** The effect happened: the hold becomes usage for good. */
  commit(reservation: string | undefined): void {
    if (!reservation) return;
    this.#book.commit(reservation);
    this.#save();
  }

  /** The effect did not happen: free the hold. */
  release(reservation: string | undefined): void {
    if (!reservation) return;
    this.#book.release(reservation);
    this.#save();
  }

  /** Every reservation the book holds (this month, plus anything still held). */
  reservations(): Reservation[] {
    return this.#book.list();
  }

  /** Residual exposure: amounts held for actions whose outcome isn't confirmed yet. */
  held(): Reservation[] {
    return this.#book.list().filter((r) => r.state === "held");
  }

  /** What to write next to state.json so a restarted desk keeps its usage. Each reservation carries its scopes. */
  snapshot(): { next: number; reservations: Reservation[] } {
    return { next: this.#next, reservations: this.#book.list() };
  }

  /** Save to `path` (defaults to the live reservations file). */
  persist(path = this.#path): void {
    if (!path) return;
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.snapshot(), null, 2));
    renameSync(tmp, path);
  }

  #save(): void {
    this.persist();
  }

  #id(): string {
    return `res-${String(this.#next++).padStart(6, "0")}`;
  }

  /** The fields evaluate() reads; the summary stays in the approval queue and the evidence. */
  #actionRequest(req: GovernedRequest) {
    const { summary: _summary, ...rest } = req;
    return rest;
  }

  /**
   * A data directory written before reservations were persisted: rebuild this month's committed usage from the
   * evidence log. Revenue is collected under money.collect (not service.deliver, as an earlier version had it).
   */
  #rebuildFromEvidence(events: readonly ZHCEvent[]): Reservation[] {
    const month = monthKey(this.#clock.now());
    const out: Reservation[] = [];
    for (const e of events) {
      if (e.type !== "money.moved" || !e.agent || monthKey(e.ts) !== month) continue;
      const action = ACTION_FOR_CATEGORY[e.category];
      if (!action) continue;
      const agent = e.agent as AgentId;
      const mandate = e.mandate ?? (this.#mandates.has(agent) ? this.#mandates.get(agent).id : undefined);
      if (!mandate) continue;
      // One version per grant: the event's own mandate, plus the current delegation parents (the book follows
      // `supersedes` from there to older versions).
      const chain = this.#mandates.has(agent) ? this.#mandates.chain(agent) : [];
      // The scope each mandate selects for this action today; the evidence records the area.
      const req = { action, domain: e.domain ?? "finance", amount: e.money, at: e.ts };
      const keys = chain.map((m) => {
        const picked = selectScope(m, req);
        return "scope" in picked ? scopeKey(picked.scope) : undefined;
      });
      out.push({
        id: `rebuilt:${e.id}`,
        mandates: [mandate, ...chain.slice(1).map((m) => m.id)],
        // Without a scope for every link, the amount counts against every scope (the conservative reading).
        scopes: chain.length && keys.every((k) => k !== undefined) ? (keys as string[]) : undefined,
        amount: { ...e.money },
        at: e.ts,
        state: "committed",
      });
    }
    return out;
  }
}

/** reservations.json as written by this version, or by 0.2.1-pre (a separate `scopes` map: id -> mandate -> scope). */
interface SavedReservations {
  next: number;
  reservations: Reservation[];
  scopes?: Record<string, Record<string, string>>;
}

/** Move an older file's per-reservation scope map into `Reservation.scopes`, aligned with `mandates`. */
function migrate(saved: SavedReservations): Reservation[] {
  return saved.reservations.map((r) => {
    if (r.scopes || !saved.scopes?.[r.id]) return r;
    const keys = r.mandates.map((m) => saved.scopes![r.id][m]);
    // A reservation whose scopes aren't all known counts against every scope, as the core treats unknown ones.
    return keys.every((k) => typeof k === "string") ? { ...r, scopes: keys } : r;
  });
}
