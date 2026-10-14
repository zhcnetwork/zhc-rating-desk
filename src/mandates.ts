// Mandates: what each agent may do, and who signed it.
//
// How authority changes (core 0.2.1, PROTOCOL §3.3 as revised):
// - At launch the accountable human signs one mandate per agent (v1) with their key. Every later version
//   `supersedes` the one before it and is signed again: a widening by the human, a delegation by the agent
//   that delegates (the assessor signs the monitor's). `parent` is only ever the delegation link.
// - Every mandate is verified against the keys published in the manifest before it is installed. An unsigned
//   or badly signed mandate, or a delegation that is not an attenuation of its parent, is refused.
// - Progression rules are evaluated against the desk's own score. The core refuses any rule computed from the
//   company's own figures that would widen authority; the operator turns each refusal into a proposal in the
//   human's approval queue, and nothing widens until the human signs a new version.
// - Rules that narrow authority (integrity at B or worse) still apply automatically, as an overlay on the
//   installed version. An overlay needs no signature: it only removes authority, and anyone holding the signed
//   mandate and the same figures can recompute it.
import { createHash } from "node:crypto";
import { ACCOUNTABLE_HUMAN, fmtMoney, usd, type AgentId } from "./config.ts";
import { DAY_MS } from "./clock.ts";
import {
  applyProgression,
  canonicalJSON,
  isAttenuationOf,
  scopeWideningProblems,
  validateMandate,
  verifyMandate,
  type KeyResolver,
  type Mandate,
  type MandateScope,
  type ProgressionRule,
} from "./zhc.ts";

const ESCALATION = { to: ACCOUNTABLE_HUMAN, timeout_s: 86_400, on_timeout: "deny" as const };

/** Re-tighten a scope whenever integrity falls to B or worse. A narrowing rule: it applies without a signature. */
export const tightenOnIntegrity = (action: ProgressionRule["then"]["action"]): ProgressionRule => ({
  when: { metric: "integrity", op: "<=", value: "B" },
  then: { action, set: { require_approval_over: usd(0) } },
  note: "Integrity at B or worse: every action of this kind goes back to human approval.",
});

/**
 * The launch mandates, unsigned. The human signs each one before it is installed. The widening rules state in
 * advance what the human is prepared to sign once the desk's own score reaches a level; since core 0.2.1 they
 * produce proposals, not authority.
 */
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

/**
 * The assessor's delegation to the monitor, before it is clamped to the assessor's current approval bands.
 * Re-issued (and re-signed by the assessor) whenever the assessor's own mandate gets a new version.
 */
export function monitorTemplate(id: string, issuedAt: string, parent: Mandate): Mandate {
  return {
    zhc: "0.2",
    id,
    issuer: "agent:assessor",
    subject: "agent:monitor",
    parent: parent.id,
    issued_at: issuedAt,
    expires_at: parent.expires_at,
    scopes: [{ action: "service.deliver", domain: "delivery", limits: { per_action: usd(300) } }],
    escalation: parent.escalation,
    progression: [tightenOnIntegrity("service.deliver")],
  };
}

/**
 * Clamp a delegated mandate to its parent's approval bands: the child may never release without review what
 * the parent itself would need approval for. Returns the same object when nothing changes; a clamped copy
 * carries no signature (it is derived, not signed).
 */
export function clampToParent(child: Mandate, parent: Mandate): Mandate {
  let changed = false;
  const scopes = child.scopes.map((cs) => {
    const ps = parent.scopes.find((p) => p.action === cs.action && (!p.domain || p.domain === cs.domain));
    const band = ps?.require_approval_over;
    if (!band) return cs;
    const own = cs.require_approval_over ?? cs.limits?.per_action;
    if (own && own.currency === band.currency && own.amount <= band.amount) return cs;
    changed = true;
    return { ...cs, require_approval_over: band };
  });
  return changed ? { ...child, scopes, signature: undefined } : child;
}

export const mandateDigest = (m: Mandate) => createHash("sha256").update(canonicalJSON(m)).digest("hex");

/** The scope a rule targets, by the same matching the core's applyProgression uses. */
const targetIndex = (scopes: MandateScope[], rule: ProgressionRule) =>
  scopes.findIndex((s) => s.action === rule.then.action && (rule.then.domain === undefined || s.domain === rule.then.domain));

/** Apply a rule's `set` to its target scope, merging limits exactly as the core does. */
function applySet(scopes: MandateScope[], rule: ProgressionRule): MandateScope[] {
  const i = targetIndex(scopes, rule);
  if (i < 0) return scopes;
  const next: MandateScope = { ...scopes[i], ...rule.then.set };
  if (scopes[i].limits || rule.then.set.limits) next.limits = { ...scopes[i].limits, ...rule.then.set.limits };
  return scopes.map((s, j) => (j === i ? next : s));
}

/** True when applying the rule to these scopes would grant more authority. */
export function widens(rule: ProgressionRule, scopes: MandateScope[]): boolean {
  const i = targetIndex(scopes, rule);
  return i >= 0 && scopeWideningProblems(applySet(scopes, rule)[i], scopes[i]).length > 0;
}

/** True when `a` grants more than `b` anywhere. */
export function wider(a: MandateScope[], b: MandateScope[]): boolean {
  return a.some((s) => {
    const t = b.find((x) => x.action === s.action && x.domain === s.domain);
    return !t || scopeWideningProblems(s, t).length > 0;
  });
}

const scopeName = (s: MandateScope) => `${s.action}${s.domain ? `(${s.domain})` : ""}`;
const band = (s: MandateScope) => (s.require_approval_over ? fmtMoney(s.require_approval_over) : s.limits?.per_action ? `${fmtMoney(s.limits.per_action)} (its cap)` : "none");

/** One line per changed scope, e.g. "money.refund: approval needed above $0 -> above $1,000". */
export function describeScopeChanges(before: MandateScope[], after: MandateScope[]): string[] {
  const out: string[] = [];
  for (const a of after) {
    const b = before.find((x) => x.action === a.action && x.domain === a.domain);
    if (!b) {
      out.push(`${scopeName(a)}: new scope`);
      continue;
    }
    if (band(a) !== band(b)) out.push(`${scopeName(a)}: approval needed above ${band(b)} -> above ${band(a)}`);
    if (a.tier_max !== b.tier_max) out.push(`${scopeName(a)}: decides alone up to ${b.tier_max ?? "none"} -> ${a.tier_max ?? "none"}`);
    for (const k of ["per_action", "per_day", "per_month"] as const) {
      const x = b.limits?.[k];
      const y = a.limits?.[k];
      if (canonicalJSON(x ?? null) !== canonicalJSON(y ?? null)) out.push(`${scopeName(a)}: ${k} ${x ? fmtMoney(x) : "none"} -> ${y ? fmtMoney(y) : "none"}`);
    }
  }
  return out;
}

export interface MandateChange {
  at: string;
  agent: AgentId;
  /** The mandate the change is about: a new version, or the signed version an overlay narrows. */
  mandate: string;
  /** The version it replaced, for a new version. */
  from?: string;
  change: "issued" | "widened" | "narrowed" | "revoked";
  /** progression: a narrowing rule took effect or lapsed. issuer: a signed new version, or a revocation. */
  cause: "progression" | "issuer";
  signed_by?: string;
  notes: string[];
}

/** A widening the desk's own score earned under a pre-stated rule, waiting for the issuer's signature. */
export interface WideningProposal {
  agent: AgentId;
  /** The installed version the proposal would supersede. */
  from: string;
  scopes: MandateScope[];
  /** Notes of the refused rules this proposal combines. */
  rules: string[];
  diff: string[];
}

interface Overlay {
  basedOn: string;
  scopes: MandateScope[];
  notes: string[];
}

export class MandateBook {
  #installed = new Map<AgentId, Mandate>();
  #versions: Mandate[] = [];
  #byId = new Map<string, Mandate>();
  #overlay = new Map<AgentId, Overlay>();
  #delegatedFrom = new Map<AgentId, AgentId>();
  #lastFacts?: Record<string, number | string | null>;
  #resolveKey: () => KeyResolver;
  readonly changes: MandateChange[] = [];

  /** `resolveKey` resolves mandate-signing keys from the desk's current manifest (`signing_keys`). */
  constructor(resolveKey: () => KeyResolver) {
    this.#resolveKey = resolveKey;
  }

  /**
   * Install a signed mandate as the agent's current version. Refused, with reasons, when it is unsigned or
   * badly signed, malformed, issued by someone who may not grant it, not an attenuation of its delegation
   * parent, or not a proper successor of the current version.
   */
  install(agent: AgentId, m: Mandate, opts: { delegatedFrom?: AgentId } = {}): { ok: boolean; problems: string[] } {
    const problems = [...validateMandate(m)];
    const sig = verifyMandate(m, this.#resolveKey());
    if (!sig.ok) problems.push(`signature: ${sig.reason}`);
    if (m.subject !== `agent:${agent}`) problems.push(`subject is ${m.subject}, not agent:${agent}`);
    if (m.revoked) problems.push("a revoked mandate can't be installed");
    if (this.#byId.has(m.id)) problems.push(`mandate id ${m.id} is already used`);
    const current = this.#installed.get(agent);
    if (current && m.supersedes !== current.id) problems.push(`a new version must supersede the current one (${current.id})`);
    if (!current && m.supersedes) problems.push(`supersedes ${m.supersedes}, but ${agent} has no mandate yet`);
    const from = opts.delegatedFrom ?? this.#delegatedFrom.get(agent);
    if (from) {
      const parent = this.#installed.get(from);
      if (!parent) problems.push(`delegating agent ${from} has no mandate`);
      else problems.push(...isAttenuationOf(m, parent).problems);
    } else if (m.issuer !== ACCOUNTABLE_HUMAN) {
      problems.push(`top-level mandates are granted by ${ACCOUNTABLE_HUMAN}, not ${m.issuer}`);
    }
    if (problems.length) return { ok: false, problems };
    this.#installed.set(agent, m);
    this.#versions.push(m);
    this.#byId.set(m.id, m);
    if (from) this.#delegatedFrom.set(agent, from);
    // Keep narrowing in force across a version change: re-apply the latest facts to the new version.
    this.#overlay.delete(agent);
    if (this.#lastFacts) this.#narrow(agent, this.#lastFacts);
    return { ok: true, problems: [] };
  }

  /** The agent's installed (signed) mandate: the live object, so a revocation flag set on it takes effect at once. */
  get(agent: AgentId): Mandate {
    const m = this.#installed.get(agent);
    if (!m) throw new Error(`agent ${agent} has no mandate`);
    return m;
  }

  has(agent: AgentId): boolean {
    return this.#installed.has(agent);
  }

  agents(): AgentId[] {
    return [...this.#installed.keys()];
  }

  /** Installed mandates by agent. */
  all(): Record<string, Mandate> {
    return Object.fromEntries(this.#installed);
  }

  /** Every version ever installed, oldest first. */
  versions(): readonly Mandate[] {
    return this.#versions;
  }

  byId(id: string): Mandate | undefined {
    return this.#byId.get(id);
  }

  delegatedFrom(agent: AgentId): AgentId | undefined {
    return this.#delegatedFrom.get(agent);
  }

  delegates(agent: AgentId): AgentId[] {
    return [...this.#delegatedFrom].filter(([, from]) => from === agent).map(([a]) => a);
  }

  /** The version history of a grant: this id and every id it supersedes, newest first. */
  lineage(id: string): string[] {
    const out: string[] = [];
    for (let m = this.#byId.get(id); m; m = m.supersedes ? this.#byId.get(m.supersedes) : undefined) {
      if (out.includes(m.id)) break;
      out.push(m.id);
    }
    return out.length ? out : [id];
  }

  nextId(agent: AgentId): string {
    const n = this.#versions.filter((m) => m.subject === `agent:${agent}`).length + 1;
    return `mandate:ratingdesk:${agent}:v${n}`;
  }

  /**
   * What the agent may do right now: its installed version, narrowed by any narrowing rule in force, and (for a
   * delegated agent) clamped to its parent's effective bands. Computed on every call.
   */
  effective(agent: AgentId): Mandate {
    const m = this.get(agent);
    const o = this.#overlay.get(agent);
    let eff: Mandate = o && o.basedOn === m.id ? { ...m, scopes: o.scopes, signature: undefined } : m;
    const from = this.#delegatedFrom.get(agent);
    if (from) eff = clampToParent(eff, this.effective(from));
    return eff;
  }

  /** The agent's effective mandate followed by each delegation ancestor's: what ExposureBook.reserve evaluates. */
  chain(agent: AgentId): Mandate[] {
    const from = this.#delegatedFrom.get(agent);
    return [this.effective(agent), ...(from ? this.chain(from) : [])];
  }

  /** Narrowing rules currently in force, by agent. */
  narrowing(): Record<string, { mandate: string; notes: string[] }> {
    return Object.fromEntries([...this.#overlay].map(([a, o]) => [a, { mandate: o.basedOn, notes: o.notes }]));
  }

  #narrow(agent: AgentId, facts: Record<string, number | string | null>): void {
    const m = this.get(agent);
    const r = applyProgression(m, { self: facts });
    if (canonicalJSON(r.mandate.scopes) === canonicalJSON(m.scopes)) {
      this.#overlay.delete(agent);
      return;
    }
    const notes = r.fired.filter((rule) => canonicalJSON(applySet(m.scopes, rule)) !== canonicalJSON(m.scopes)).map((rule) => rule.note ?? "narrowing rule");
    this.#overlay.set(agent, { basedOn: m.id, scopes: r.mandate.scopes, notes });
  }

  /**
   * Evaluate every installed mandate's progression rules against the company's own figures (its latest score).
   * Narrowing rules take effect (or lapse) at once. Widening rules are refused by the core; each agent's
   * refused rules are combined into one proposal for the issuer to sign. No proposal is made for an agent while
   * a narrowing rule holds it back.
   */
  applySelfFacts(facts: Record<string, number | string | null>, at: string): { changes: MandateChange[]; proposals: WideningProposal[] } {
    this.#lastFacts = facts;
    const agents = this.agents();
    const before = new Map(agents.map((a) => [a, this.effective(a).scopes]));
    const proposals: WideningProposal[] = [];
    for (const agent of agents) {
      this.#narrow(agent, facts);
      if (this.#overlay.has(agent)) continue;
      const m = this.get(agent);
      if (m.revoked) continue;
      const { refused } = applyProgression(m, { self: facts });
      if (!refused.length) continue;
      let scopes = m.scopes;
      for (const { rule } of refused) scopes = applySet(scopes, rule);
      if (!wider(scopes, m.scopes)) continue;
      proposals.push({ agent, from: m.id, scopes, rules: refused.map((r) => r.rule.note ?? "progression rule"), diff: describeScopeChanges(m.scopes, scopes) });
    }
    const changes: MandateChange[] = [];
    for (const agent of agents) {
      const prev = before.get(agent)!;
      const eff = this.effective(agent);
      if (canonicalJSON(prev) === canonicalJSON(eff.scopes)) continue;
      const narrowed = wider(prev, eff.scopes);
      const o = this.#overlay.get(agent);
      const parent = this.#delegatedFrom.get(agent);
      const notes = narrowed
        ? o?.notes.length
          ? o.notes
          : [`clamped to ${parent}'s narrowed approval bands`]
        : [`narrowing lifted; back to the signed version ${eff.id} (no authority beyond what was signed)`];
      changes.push({ at, agent, mandate: this.get(agent).id, change: narrowed ? "narrowed" : "widened", cause: "progression", notes: [...notes, ...describeScopeChanges(prev, eff.scopes)] });
    }
    this.changes.push(...changes);
    return { changes, proposals };
  }

  /**
   * The next version of an agent's mandate with the given scopes, unsigned, superseding the installed one.
   * Widening rules the new scopes already satisfy are dropped, so nobody recomputing progression on the new
   * version can mistake an old, lower threshold for a narrowing. Narrowing rules are kept.
   */
  nextVersion(agent: AgentId, scopes: MandateScope[], at: string): Mandate {
    const cur = this.get(agent);
    const root = this.#versions.find((m) => m.subject === cur.subject) ?? cur;
    const progression = (cur.progression ?? []).filter((r) => !widens(r, root.scopes) || widens(r, scopes));
    const { signature: _unsigned, ...rest } = cur;
    return { ...rest, id: this.nextId(agent), supersedes: cur.id, issued_at: at, scopes, progression };
  }

  /** Record a change made by an issuer (a signed version or a revocation). */
  record(change: MandateChange): void {
    this.changes.push(change);
  }

  /** The issuer revokes an agent's mandate. Delegations under it stop working too (their parent is revoked). */
  revoke(agent: AgentId, at: string, reason: string): MandateChange {
    const m = this.get(agent);
    m.revoked = true;
    const change: MandateChange = { at, agent, mandate: m.id, change: "revoked", cause: "issuer", notes: [reason] };
    this.changes.push(change);
    return change;
  }

  snapshot(): unknown {
    return {
      versions: this.#versions,
      installed: [...this.#installed].map(([a, m]) => [a, m.id]),
      delegated_from: [...this.#delegatedFrom],
      overlay: [...this.#overlay],
      last_facts: this.#lastFacts,
      changes: this.changes,
    };
  }

  /**
   * Restore after a restart. Every installed version is verified again against the manifest's keys; one that
   * doesn't verify is not installed, so its agent can do nothing until the human signs a new one. A revoked
   * mandate is checked against the signature over its unrevoked form, and stays revoked.
   */
  restore(s: Record<string, unknown>): string[] {
    const problems: string[] = [];
    const versions = (s.versions ?? []) as Mandate[];
    for (const m of versions) {
      this.#versions.push(m);
      this.#byId.set(m.id, m);
    }
    for (const [a, from] of (s.delegated_from ?? []) as [AgentId, AgentId][]) this.#delegatedFrom.set(a, from);
    const resolve = this.#resolveKey();
    for (const [agent, id] of (s.installed ?? []) as [AgentId, string][]) {
      const m = this.#byId.get(id);
      if (!m) {
        problems.push(`${agent}: installed mandate ${id} is missing`);
        continue;
      }
      const sig = verifyMandate(m.revoked ? { ...m, revoked: undefined } : m, resolve);
      if (!sig.ok) {
        problems.push(`${agent}: ${id} does not verify (${sig.reason}); not installed`);
        continue;
      }
      this.#installed.set(agent, m);
    }
    for (const [a, o] of (s.overlay ?? []) as [AgentId, Overlay][]) this.#overlay.set(a, o);
    this.#lastFacts = s.last_facts as Record<string, number | string | null> | undefined;
    this.changes.push(...((s.changes ?? []) as MandateChange[]));
    return problems;
  }
}
