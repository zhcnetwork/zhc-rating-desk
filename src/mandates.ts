// Mandates: what each agent may do, signed off by the accountable human.
//
// The human signs one base mandate per agent. Each base mandate carries progression rules
// ("when the desk's own measured profile reaches X, widen scope Y"). Every heartbeat the operator
// recomputes each agent's effective mandate from its *base* mandate and the latest self-score, so
// autonomy is earned, and is taken back automatically if the metrics fall (see the integrity rules).
import { createHash } from "node:crypto";
import { ACCOUNTABLE_HUMAN, usd, type AgentId } from "./config.ts";
import { DAY_MS } from "./clock.ts";
import { applyProgression, canonicalJSON, isAttenuationOf, type Mandate, type ProgressionRule } from "./zhc.ts";

const ESCALATION = { to: ACCOUNTABLE_HUMAN, timeout_s: 86_400, on_timeout: "deny" as const };

/** Re-tighten a scope whenever integrity falls to B or worse. Listed last so it overrides any widening. */
export const tightenOnIntegrity = (action: ProgressionRule["then"]["action"]): ProgressionRule => ({
  when: { metric: "integrity", op: "<=", value: "B" },
  then: { action, set: { require_approval_over: usd(0) } },
  note: "Integrity at B or worse: every action of this kind goes back to human approval.",
});

export function baseMandates(issuedAt: string): Record<Exclude<AgentId, "monitor">, Mandate> {
  const expires = new Date(Date.parse(issuedAt) + 183 * DAY_MS).toISOString();
  const m = (agent: AgentId, scopes: Mandate["scopes"], progression: ProgressionRule[] = []): Mandate => ({
    zhc: "0.2",
    id: `mandate:ratingdesk:${agent}:v1`,
    issuer: ACCOUNTABLE_HUMAN,
    subject: `agent:${agent}`,
    issued_at: issuedAt,
    expires_at: expires,
    scopes,
    escalation: ESCALATION,
    progression,
  });

  return {
    intake: m("intake", [
      { action: "decision.make", domain: "sales", tier_max: "tactical" },
      { action: "network.sell", limits: { per_action: usd(3000) } },
    ]),

    assessor: m(
      "assessor",
      [
        // Releasing a report. At launch every report is reviewed by the human before it goes out.
        { action: "service.deliver", domain: "delivery", limits: { per_action: usd(3000) }, require_approval_over: usd(0) },
        { action: "attestation.issue", limits: { per_action: usd(3000) }, require_approval_over: usd(0) },
      ],
      [
        { when: { metric: "level", op: ">=", value: 2 }, then: { action: "service.deliver", set: { require_approval_over: usd(1000) } }, note: "At ZH2, claimed and measured reports release without review; attested reports are still reviewed." },
        { when: { metric: "level", op: ">=", value: 3 }, then: { action: "service.deliver", set: { require_approval_over: usd(3000) } }, note: "At ZH3, all reports release without review." },
        { when: { metric: "level", op: ">=", value: 3 }, then: { action: "attestation.issue", set: { require_approval_over: usd(3000) } }, note: "At ZH3, attestations are signed without review." },
        tightenOnIntegrity("service.deliver"),
        tightenOnIntegrity("attestation.issue"),
      ],
    ),

    billing: m(
      "billing",
      [
        // Collecting payment for a sale at the published price.
        { action: "money.collect", domain: "finance", limits: { per_action: usd(3000), per_day: usd(40000) }, require_approval_over: usd(2000) },
        { action: "money.refund", limits: { per_action: usd(3000), per_day: usd(6000) }, require_approval_over: usd(0) },
        { action: "money.spend", limits: { per_action: usd(200), per_month: usd(1500) } },
        { action: "money.vendor_payment", limits: { per_action: usd(300), per_month: usd(600) } },
      ],
      [
        { when: { metric: "level", op: ">=", value: 2 }, then: { action: "money.refund", set: { require_approval_over: usd(500) } }, note: "At ZH2, refunds up to $500 no longer need approval." },
        { when: { metric: "level", op: ">=", value: 3 }, then: { action: "money.refund", set: { require_approval_over: usd(1000) } }, note: "At ZH3, refunds up to $1,000 no longer need approval." },
        tightenOnIntegrity("money.refund"),
      ],
    ),

    integrity: m("integrity", [{ action: "decision.make", domain: "governance", tier_max: "tactical" }]),

    operator: m(
      "operator",
      [
        // Price changes are operational decisions. At launch the operator may only propose them.
        { action: "pricing.change", tier_max: "tactical", max_relative_change: 0.2 },
        { action: "decision.make", domain: "operations", tier_max: "operational" },
        { action: "network.buy", limits: { per_action: usd(300) }, counterparty: { min_level: 2, min_integrity: "B", min_assurance: "measured" } },
        { action: "process.change", tier_max: "operational" },
      ],
      [{ when: { metric: "level", op: ">=", value: 2 }, then: { action: "pricing.change", set: { tier_max: "operational" } }, note: "At ZH2, the operator changes prices (±20%) without approval." }],
    ),
  };
}

export interface Signoff {
  mandate: string;
  signed_by: string;
  signed_at: string;
  /** sha256 of the canonical mandate. A production deployment would carry a JWS from the issuer's key. */
  sha256: string;
}

export interface MandateChange {
  at: string;
  agent: AgentId;
  from: string;
  to: string;
  notes: string[];
}

const digest = (m: Mandate) => createHash("sha256").update(canonicalJSON(m)).digest("hex");

/**
 * Clamp a delegated mandate to its parent's current approval bands: the child may never release
 * without review what the parent itself would need approval for.
 */
export function clampToParent(child: Mandate, parent: Mandate): Mandate {
  const scopes = child.scopes.map((cs) => {
    const ps = parent.scopes.find((p) => p.action === cs.action && (!p.domain || p.domain === cs.domain));
    const band = ps?.require_approval_over;
    if (!band) return cs;
    const own = cs.require_approval_over ?? cs.limits?.per_action;
    if (own && own.currency === band.currency && own.amount <= band.amount) return cs;
    return { ...cs, require_approval_over: band };
  });
  return { ...child, scopes };
}

export class MandateBook {
  #base = new Map<AgentId, Mandate>();
  #current = new Map<AgentId, Mandate>();
  #version = new Map<AgentId, number>();
  /** Delegated agent -> the agent it was delegated from. */
  #delegatedFrom = new Map<AgentId, AgentId>();
  readonly signoffs: Signoff[] = [];
  readonly changes: MandateChange[] = [];

  constructor(issuedAt: string) {
    for (const [agent, mandate] of Object.entries(baseMandates(issuedAt)) as [AgentId, Mandate][]) {
      this.#install(agent, mandate, ACCOUNTABLE_HUMAN, issuedAt);
    }
  }

  #install(agent: AgentId, mandate: Mandate, signedBy: string, at: string) {
    this.#base.set(agent, mandate);
    this.#current.set(agent, mandate);
    this.#version.set(agent, 1);
    this.signoffs.push({ mandate: mandate.id, signed_by: signedBy, signed_at: at, sha256: digest(mandate) });
  }

  get(agent: AgentId): Mandate {
    const m = this.#current.get(agent);
    if (!m) throw new Error(`agent ${agent} has no mandate`);
    return m;
  }

  has(agent: AgentId): boolean {
    return this.#current.has(agent);
  }

  all(): Record<string, Mandate> {
    return Object.fromEntries(this.#current);
  }

  /**
   * Recompute every effective mandate from its base mandate and the latest facts.
   * Returns the agents whose effective scopes changed.
   */
  progress(facts: Record<string, number | string | null>, at: string): MandateChange[] {
    const changed: MandateChange[] = [];
    // Parents first, so delegated mandates are clamped against their parent's new scopes.
    const order = [...this.#base].sort(([a], [b]) => Number(this.#delegatedFrom.has(a)) - Number(this.#delegatedFrom.has(b)));
    for (const [agent, base] of order) {
      const progressed = applyProgression(base, facts);
      const fired = progressed.fired;
      const from = this.#delegatedFrom.get(agent);
      const next = from ? clampToParent(progressed.mandate, this.get(from)) : progressed.mandate;
      const cur = this.#current.get(agent)!;
      if (canonicalJSON(next.scopes) === canonicalJSON(cur.scopes)) continue;
      const v = this.#version.get(agent)! + 1;
      this.#version.set(agent, v);
      const id = `${base.id.replace(/:v\d+$/, "")}:v1.${v - 1}`;
      this.#current.set(agent, { ...next, id, parent: base.id });
      const change = { at, agent, from: cur.id, to: id, notes: fired.length ? fired.map((r) => r.note ?? (Array.isArray(r.when) ? r.when : [r.when]).map((c) => `${c.metric} ${c.op} ${c.value}`).join(" and ")) : ["metrics fell below every progression rule; back to the base mandate"] };
      this.changes.push(change);
      changed.push(change);
    }
    return changed;
  }

  /** Install a mandate delegated by one agent to another. It must be an attenuation of the parent's current mandate. */
  delegate(child: Mandate, to: AgentId, from: AgentId, at: string): { ok: boolean; problems: string[] } {
    const parent = this.get(from);
    const check = isAttenuationOf(child, parent);
    if (!check.ok) return check;
    this.#install(to, { ...child, parent: parent.id }, `agent:${from}`, at);
    this.#delegatedFrom.set(to, from);
    return check;
  }
}
