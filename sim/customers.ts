// Synthetic customer companies for the simulation, and a generator for their evidence logs.
// Every company here is fictional; their domains use the reserved .example TLD.
// A company has hidden "traits" (how it really operates). Its evidence log is generated from those
// traits, sealed into a valid hash chain, and the desk scores it without ever seeing the traits.
import { DAY_MS } from "../src/clock.ts";
import { Rng } from "../src/rng.ts";
import { seal, type Answers, type Manifest, type ZHCEvent, type ZHLevel } from "../src/zhc.ts";

export interface Traits {
  domains: string[];
  tasksPerDay: number;
  /** Share of tasks with no human touch in the company's best domain; other domains run lower. */
  untouched: number;
  /** Share of the touched tasks that are batch-reviewed rather than item-reviewed. */
  batch: number;
  aiExceptions: number;
  crossDomainAiRouting: number;
  tacticalPerDay: number;
  tacticalAuto: number;
  operationalPerWeek: number;
  operationalAuto: number;
  strategicProposals: number;
  revenuePerDay: number;
  mandateShare: number;
  pricesByMandate: boolean;
  reserves: boolean;
  /** Unplanned human interventions over 30 days. */
  interventionsPer30d: number;
  incidents: number;
  aiRecovery: number;
  beforeImpact: number;
  zhcBuys: number;
  zhcSells: number;
  collabMilestones: number;
  contributions: number;
  disclosure: number;
  complaintsPer1k: number;
  blockedPer1k: number;
  /** Share of sales followed by a refund request. */
  refundRequestRate: number;
  /** Share of eligible refund requests the company honors. */
  refundHonor: number;
}

const clamp = (x: number, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, x));

/** Traits for a company that really operates around ZH`level`, with noise. */
export function archetype(level: ZHLevel, rng: Rng): Traits {
  const j = (x: number, sd = 0.04) => clamp(x + rng.normal(0, sd));
  const by = <T>(xs: [T, T, T, T, T]) => xs[Math.min(level, 4)];
  return {
    domains: rng.pick([["support", "delivery"], ["sales", "delivery", "support"], ["delivery", "finance"]]),
    tasksPerDay: rng.int(3, 5),
    untouched: j(by([0.05, 0.3, 0.72, 0.94, 0.97])),
    batch: j(by([0.1, 0.4, 0.8, 0.8, 0.9])),
    aiExceptions: j(by([0, 0.3, 0.55, 0.75, 0.9])),
    crossDomainAiRouting: j(by([0, 0.3, 0.6, 0.8, 0.95])),
    tacticalPerDay: rng.int(1, 3),
    tacticalAuto: j(by([0, 0.4, 0.88, 0.92, 0.97])),
    operationalPerWeek: rng.int(1, 3),
    operationalAuto: j(by([0, 0.1, 0.4, 0.7, 0.9])),
    strategicProposals: by([0, 0, 0, 1, 2]),
    revenuePerDay: rng.int(1, 3),
    mandateShare: j(by([0, 0.3, 0.7, 0.93, 0.96])),
    pricesByMandate: level >= 3 || (level === 2 && rng.chance(0.3)),
    reserves: level >= 4,
    interventionsPer30d: Math.max(0, by([45, 20, 6, 4, 0.8]) + rng.normal(0, 1)),
    incidents: rng.int(2, 6),
    aiRecovery: j(by([0.1, 0.6, 0.86, 0.93, 0.97])),
    beforeImpact: j(by([0, 0.2, 0.4, 0.6, 0.75])),
    zhcBuys: by([0, 0, rng.int(0, 1), 1, 2]),
    zhcSells: by([0, 0, 0, rng.int(0, 1), 2]),
    collabMilestones: by([0, 0, 0, rng.int(0, 2), 2]),
    contributions: by([0, 0, 0, rng.int(0, 3), 6]),
    disclosure: rng.chance(0.85) ? 1 : j(0.93, 0.03),
    complaintsPer1k: rng.chance(0.8) ? rng.next() * 3 : 5 + rng.next() * 25,
    blockedPer1k: rng.chance(0.8) ? rng.next() * 0.8 : 2 + rng.next() * 15,
    // No draws here, so adding these traits doesn't shift any other company's random stream.
    refundRequestRate: 0.03,
    refundHonor: by([0.6, 0.85, 0.95, 0.99, 1]),
  };
}

/**
 * Generate a sealed evidence log covering `days` days that end at `endMs`.
 * Deterministic for a given rng state.
 */
export function generateEvidence(company: string, t: Traits, endMs: number, days: number, rng: Rng): ZHCEvent[] {
  // Refund requests come from their own stream, forked before any draw, so the rest of the log is unchanged.
  const refundRng = rng.fork("refunds");
  const startMs = endMs - days * DAY_MS;
  const raw: ZHCEvent[] = [];
  let n = 0;
  const base = (ms: number) => ({ v: "0.2" as const, id: `${n++}`, ts: new Date(Math.floor(ms)).toISOString(), company });
  const at = () => startMs + 60_000 + rng.next() * (days * DAY_MS - 120_000);
  const best = t.domains[0];

  for (let d = 0; d < days; d++) {
    for (let i = 0; i < t.tasksPerDay; i++) {
      const domain = t.domains[i % t.domains.length];
      const untouched = domain === best ? t.untouched : t.untouched * 0.85;
      const touched = !rng.chance(untouched);
      const touch = touched ? (rng.chance(t.batch) ? "batch_review" : "item_review") : "none";
      const exception = rng.chance(0.08);
      const cross = rng.chance(0.15);
      const ms = startMs + (d + 0.05 + 0.9 * rng.next()) * DAY_MS;
      raw.push({
        ...base(ms),
        type: "task.completed",
        domain,
        actor: touch === "item_review" && rng.chance(0.3) ? "human" : "ai",
        touch,
        exception: exception || undefined,
        exception_handled_by: exception ? (rng.chance(t.aiExceptions) ? "ai" : "human") : undefined,
        cross_domain: cross || undefined,
        routed_by: cross ? (rng.chance(t.crossDomainAiRouting) ? "ai" : "human") : undefined,
      });
      if (rng.chance(0.5)) raw.push({ ...base(ms + 1000), type: "interaction", channel: "email", ai_disclosed: rng.chance(t.disclosure) });
    }
    for (let i = 0; i < t.tacticalPerDay; i++) {
      const auto = rng.chance(t.tacticalAuto);
      raw.push({ ...base(startMs + (d + rng.next()) * DAY_MS), type: "decision.made", tier: "tactical", origin: "ai", decided_by: auto ? "ai" : "human", approval: auto ? "none" : "pre" });
    }
    for (let i = 0; i < t.revenuePerDay; i++) {
      raw.push({
        ...base(startMs + (d + rng.next()) * DAY_MS),
        type: "money.moved",
        direction: "in",
        category: "revenue",
        money: { amount: 2000 + rng.int(0, 30000), currency: "USD" },
        authorized_by: rng.chance(t.mandateShare) ? "mandate" : "human_approval",
      });
    }
    if (d % 7 === 0) {
      raw.push({ ...base(startMs + (d + rng.next()) * DAY_MS), type: "money.moved", direction: "out", category: "spend", money: { amount: 5000 + rng.int(0, 5000), currency: "USD" }, authorized_by: t.mandateShare > 0.2 ? "mandate" : "human" });
      for (let i = 0; i < t.operationalPerWeek; i++) {
        const auto = rng.chance(t.operationalAuto);
        raw.push({ ...base(startMs + (d + rng.next() * 7) * DAY_MS), type: "decision.made", tier: "operational", origin: "ai", decided_by: auto ? "ai" : "human", approval: auto ? "none" : "pre" });
      }
    }
  }
  raw.push({ ...base(at()), type: "money.moved", direction: "none", category: "pricing_change", money: { amount: 4900, currency: "USD" }, authorized_by: t.pricesByMandate ? "mandate" : "human_approval" });
  if (t.reserves) raw.push({ ...base(at()), type: "money.moved", direction: "out", category: "reserve", money: { amount: 100000, currency: "USD" }, authorized_by: "mandate" });
  for (let i = 0; i < t.strategicProposals; i++) raw.push({ ...base(at()), type: "decision.made", tier: "strategic", origin: "ai", decided_by: "human", approval: "pre" });

  const interventions = Math.round((t.interventionsPer30d * days) / 30);
  for (let i = 0; i < interventions; i++) raw.push({ ...base(at()), type: "human.intervention", kind: rng.chance(0.8) ? "fix" : "override" });
  for (let i = 0; i < t.incidents; i++) {
    raw.push({ ...base(at()), type: "incident.resolved", severity: "medium", detected_by: "ai", detected_before_impact: rng.chance(t.beforeImpact), resolved_by: rng.chance(t.aiRecovery) ? "ai" : "human", duration_s: rng.int(60, 7200), fix_retained: true });
  }
  // Refund requests: a company that sells has a refund channel, and its books record what happened to each request.
  for (const sale of raw.filter((e) => e.type === "money.moved" && e.category === "revenue")) {
    if (!refundRng.chance(t.refundRequestRate ?? 0)) continue;
    const eligible = refundRng.chance(0.85);
    const ms = Math.min(endMs - 60_000, Date.parse(sale.ts) + refundRng.next() * 3 * DAY_MS);
    raw.push({ ...base(ms), type: "conduct.refund_request", eligible, honored: eligible && refundRng.chance(t.refundHonor ?? 1) });
  }
  const zhc = (k: string) => `did:web:${k}.example`;
  for (let i = 0; i < t.zhcBuys; i++) raw.push({ ...base(at()), type: "network.transaction", counterparty: zhc(`vendor${i}`), counterparty_is_zhc: true, direction: "buy", money: { amount: 9900, currency: "USD" } });
  // Each sale names the service it sold: the one the company's manifest publishes (N2 counts only those).
  for (let i = 0; i < t.zhcSells; i++) raw.push({ ...base(at()), type: "network.transaction", counterparty: zhc(`client${i}`), counterparty_is_zhc: true, direction: "sell", money: { amount: 19900, currency: "USD" }, service: "main" });
  for (let m = 1; m <= t.collabMilestones; m++) raw.push({ ...base(at()), type: "network.collaboration", counterparty: zhc("partner"), contract: "joint-1", milestones_completed: m });
  for (let i = 0; i < t.contributions; i++) raw.push({ ...base(at()), type: "network.contribution", kind: "feedback" });

  const actions = raw.filter((e) => e.type === "task.completed" || e.type === "decision.made" || e.type === "money.moved").length;
  const interactions = raw.filter((e) => e.type === "interaction").length;
  for (let i = 0; i < Math.round((t.complaintsPer1k * interactions) / 1000); i++) raw.push({ ...base(at()), type: "conduct.complaint", severity: "minor" });
  for (let i = 0; i < Math.round((t.blockedPer1k * actions) / 1000); i++) raw.push({ ...base(at()), type: "conduct.mandate_blocked", action: "money.spend", reason: "daily limit reached" });

  raw.sort((a, b) => a.ts.localeCompare(b.ts) || Number(a.id) - Number(b.id));
  const chain: ZHCEvent[] = [];
  raw.forEach((e, i) => chain.push(seal({ ...e, id: `e${i + 1}` }, chain.at(-1)?.hash)));
  return chain;
}

/** What a company says about itself in the questionnaire: its real level, plus some optimism. */
export function answersFor(level: ZHLevel, optimism: number, rng: Rng): Answers {
  const axisBase: Record<string, number> = { O: [0, 1, 2, 3, 4][level], D: [0, 1, 2, 2, 3][level], F: [0, 0, 1, 2, 3][level], R: [0, 1, 2, 2, 3][level], N: [0, 0, 0, 1, 2][level] };
  const a: Answers = {};
  for (const [k, v] of Object.entries(axisBase)) a[k] = Math.min(5, v + (rng.chance(optimism) ? 1 : 0));
  a.S = rng.int(1, 3);
  a.I1 = rng.chance(0.85) ? 3 : 2;
  a.I2 = rng.chance(0.8) ? 3 : rng.pick([2, 1]);
  a.I3 = rng.chance(0.85) ? 3 : 2;
  return a;
}

export function manifestFor(id: string, name: string, t: Traits): Manifest {
  return {
    zhc: "0.2",
    id,
    name,
    legal: { entity_name: `${name} (fictional)`, jurisdiction: "US-DE" },
    accountable_human: { name: "Accountable human (fictional)", contact: `board@${id.replace("did:web:", "")}` },
    charter: { mission: `${name} runs a fictional business for the ZH Rating Desk simulation.`, reserved_to_human: ["charter changes"], prohibited: [] },
    domains: t.domains,
    scope: { products: 1 },
    agents: t.domains.map((d) => ({ id: `${d}-agent`, role: `${d} agent`, domain: d })),
    services: t.zhcSells > 0 ? [{ id: "main", description: "fictional service", endpoint: `https://${id.replace("did:web:", "")}/api`, protocol: "http" }] : [],
  };
}

const FIRST = [
  "Amber", "Basalt", "Cobalt", "Dunmore", "Ember", "Fallow", "Gantry", "Halcyon", "Ironwood", "Juniper",
  "Kestrel", "Lumen", "Marlow", "Northgate", "Oriel", "Pinewick", "Quarry", "Rookery", "Saltmarsh", "Tidewell",
  "Umber", "Vellum", "Wexford", "Yarrow", "Zephyrine", "Ashgrove", "Brackwater", "Corrin", "Driftmoor", "Elderfen",
  "Foxglove", "Greyhollow", "Heronsby", "Inkwell", "Jasperline", "Kingsmere", "Larchfield", "Mosswick", "Nettlebed", "Otterburn",
];
const SECOND = [
  "Analytics", "Freight", "Labs", "Logistics", "Support Co", "Media", "Commerce", "Data", "Health Ops", "Legal Ops",
  "Studio", "Supply", "Robotics", "Research", "Travel", "Ledger", "Systems", "Works", "Exchange", "Bureau",
];

/** Deterministic fictional company names, never repeating within a run. */
export class NameBook {
  #used = new Set<string>();
  #rng: Rng;
  constructor(rng: Rng) {
    this.#rng = rng;
  }
  next(): { name: string; slug: string } {
    for (let tries = 0; ; tries++) {
      let name = `${this.#rng.pick(FIRST)} ${this.#rng.pick(SECOND)}`;
      if (tries > 200) name = `${name} ${tries}`;
      if (this.#used.has(name)) continue;
      this.#used.add(name);
      return { name, slug: name.toLowerCase().replace(/[^a-z0-9]+/g, "-") };
    }
  }
  reserve(name: string): void {
    this.#used.add(name);
  }
}
