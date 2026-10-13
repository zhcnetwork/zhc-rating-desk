// The simulated world around the desk: customers arriving, payment rails failing, a human who
// approves things once a day, and a handful of scripted moments. The desk inside is the real Desk;
// only its surroundings are simulated. Nothing here writes to the desk's evidence log directly:
// every event comes from an agent or from the desk's governance-layer methods (halt, interventions,
// complaints), exactly as in a live deployment.
import { DAY_MS, SimClock } from "../src/clock.ts";
import { fmtMoney, LAUNCH_PRICES, usd, type Tier } from "../src/config.ts";
import { Desk, type StoryEntry } from "../src/desk.ts";
import { HaltedError } from "../src/governor.ts";
import { simulationKeys } from "../src/keys.ts";
import { NarrativeService, NarrativeUnavailableError, templateWriter, type NarrativeInput, type NarrativeWriter } from "../src/narrative.ts";
import { SimulatedRail } from "../src/rails/simulated.ts";
import { Rng } from "../src/rng.ts";
import type { AssessmentRequest, Engagement } from "../src/types.ts";
import { formatProfile, type Attestation, type Manifest, type ZHCEvent, type ZHLevel } from "../src/zhc.ts";
import { answersFor, archetype, generateEvidence, manifestFor, NameBook, type Traits } from "./customers.ts";

export const SIM_START = "2026-07-01T00:00:00.000Z";

/** Stands in for a hosted model in the simulation: writes template text, and can have an outage. */
class SimulatedModelWriter implements NarrativeWriter {
  readonly name = "simulated-model";
  down = false;
  async write(i: NarrativeInput): Promise<string> {
    if (this.down) throw new NarrativeUnavailableError("simulated-model: provider outage (HTTP 529)");
    return templateWriter.write(i);
  }
}

interface SimCompany {
  id: string;
  name: string;
  isZhc: boolean;
  level: ZHLevel;
  traits?: Traits;
  manifest?: Manifest;
  /** Days of history the company had when it first appeared. */
  historyDays: number;
  firstDay: number;
  wtp: number;
  optimism: number;
  monitoringInterest: number;
  seed: number;
  lastMeasuredDay?: number;
  tamper?: boolean;
}

export interface TimelineEntry {
  day: number;
  date: string;
  profile: string;
  level: number;
  axes: Record<string, number>;
  integrity: string;
  assurance: string;
  limited_by: string[];
  events: number;
  revenue_to_date: number;
  requests: number;
  human_approvals: number;
  interventions: number;
}

export interface DaySummary {
  day: number;
  date: string;
  requests: number;
  turned_away: number;
  sold: number;
  revenue: number;
  refunds: number;
  approvals: number;
  profile: string;
  story: StoryEntry[];
}

export interface SimResult {
  desk: Desk;
  final: ReturnType<Desk["selfScore"]>;
  timeline: TimelineEntry[];
  days: DaySummary[];
  attestations: { file: string; attestation: Attestation }[];
  notable: { day: number; at: string; caption: string; event?: string }[];
  stats: Record<string, number>;
}

export interface SimOptions {
  seed: number;
  days: number;
  onDay?: (d: DaySummary) => void;
}

const dayOf = (ms: number) => Math.floor((ms - Date.parse(SIM_START)) / DAY_MS) + 1;

export async function runSimulation(opts: SimOptions): Promise<SimResult> {
  const rng = new Rng(opts.seed);
  const arrivalsRng = rng.fork("arrivals");
  const worldRng = rng.fork("world");
  const names = new NameBook(rng.fork("names"));
  const clock = new SimClock(SIM_START);
  const primary = new SimulatedRail("simulated-primary");
  const backup = new SimulatedRail("simulated-backup");
  const model = new SimulatedModelWriter();
  const companies = new Map<string, SimCompany>();

  const evidenceFor = (c: SimCompany, atMs: number): ZHCEvent[] | undefined => {
    if (!c.traits) return undefined;
    const today = dayOf(atMs);
    const days = Math.min(90, c.historyDays + Math.max(0, today - c.firstDay));
    return generateEvidence(c.id, c.traits, atMs, days, new Rng(c.seed * 7919 + today));
  };
  const jsonl = (events: ZHCEvent[]) => events.map((e) => JSON.stringify(e)).join("\n") + "\n";

  const desk = new Desk({
    clock,
    rails: [primary, backup],
    keys: simulationKeys(opts.seed),
    narrative: new NarrativeService(model),
    launchedAt: SIM_START,
    directory: async (id) => {
      const c = companies.get(id);
      if (!c) return undefined;
      const ev = evidenceFor(c, clock.ms());
      return { manifest: c.manifest, evidence_jsonl: ev ? jsonl(ev) : undefined };
    },
  });

  // --- the cast ------------------------------------------------------------------

  const addCompany = (name: string, isZhc: boolean, level: ZHLevel, extra: Partial<SimCompany> = {}): SimCompany => {
    names.reserve(name);
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
    const crng = rng.fork(`company:${slug}`);
    const traits = isZhc ? archetype(level, crng) : undefined;
    const id = `did:web:${slug}.example`;
    const c: SimCompany = {
      id,
      name,
      isZhc,
      level,
      traits,
      manifest: traits ? manifestFor(id, name, traits) : undefined,
      historyDays: crng.int(22, 90),
      firstDay: dayOf(clock.ms()),
      wtp: Math.exp(crng.normal(0.3, 0.28)),
      optimism: 0.2 + crng.next() * 0.5,
      monitoringInterest: crng.next(),
      seed: crng.int(1, 2 ** 30),
      ...extra,
    };
    companies.set(id, c);
    return c;
  };
  const newCompany = (): SimCompany => {
    const isZhc = arrivalsRng.chance(0.45);
    const r = arrivalsRng.next();
    const level = (isZhc ? (r < 0.15 ? 1 : r < 0.5 ? 2 : r < 0.85 ? 3 : 4) : r < 0.3 ? 0 : r < 0.8 ? 1 : 2) as ZHLevel;
    return addCompany(names.next().name, isZhc, level);
  };

  /** The scripted counterparties are well-run companies; their traits are pinned rather than random. */
  const steady = (c: SimCompany) => {
    Object.assign(c.traits!, { aiRecovery: 1, disclosure: 1, complaintsPer1k: 1, blockedPer1k: 0.2, interventionsPer30d: 2 });
    return c;
  };
  const ledgerLoop = steady(addCompany("LedgerLoop", true, 3, { historyDays: 120 }));
  const cheapBooks = addCompany("Cheapbooks Autopilot", true, 1, { historyDays: 30 });
  cheapBooks.traits = undefined; // publishes a manifest, but no evidence
  const coverlattice = steady(addCompany("Coverlattice Mutual", true, 3, { historyDays: 120, wtp: 2 }));
  const brightmoor = addCompany("Brightmoor Analytics", true, 2, { historyDays: 50, tamper: true, wtp: 2 });
  const quillfeather = addCompany("Quillfeather Freight", true, 2, { historyDays: 60, wtp: 2 });
  const hollowmere = addCompany("Hollowmere Labs", true, 1, { historyDays: 45, wtp: 2 });
  desk.operator.vendorCandidates = [
    { id: cheapBooks.id, name: cheapBooks.name, service: "bookkeeping and reconciliation", monthly: usd(79) },
    { id: ledgerLoop.id, name: ledgerLoop.name, service: "bookkeeping and reconciliation", monthly: usd(99) },
  ];

  // --- requests -------------------------------------------------------------------

  const engagementsByCompany = new Map<string, Engagement[]>();
  let turnedAway = 0;

  const request = (c: SimCompany, tier: Tier, extra: Partial<AssessmentRequest> = {}): AssessmentRequest => {
    const reputation = 1 + Math.min(0.3, [...desk.engagements.values()].filter((e) => e.attestation).length * 0.006);
    const req: AssessmentRequest = {
      customer: { id: c.id, name: c.name, manifest: c.manifest },
      tier,
      max_price: usd(Math.round((LAUNCH_PRICES[tier].amount / 100) * c.wtp * reputation)),
      channel: c.isZhc ? "a2a" : "http",
      subscribe_monitoring: c.isZhc && c.monitoringInterest > 0.6,
      idempotency_key: `${c.id}:${clock.now()}`,
      ...extra,
    };
    if (tier === "claimed") req.answers = answersFor(c.level, c.optimism, rng.fork(`answers:${c.id}`));
    else {
      const ev = evidenceFor(c, clock.ms())!;
      if (c.tamper) {
        // Turn one human fix into a "routine" review so it stops counting against resilience, without re-sealing.
        const i = ev.findIndex((e) => e.type === "human.intervention");
        if (i >= 0) ev[i] = { ...(ev[i] as Extract<ZHCEvent, { type: "human.intervention" }>), kind: "routine" };
      }
      req.evidence_jsonl = jsonl(ev);
    }
    return req;
  };

  const submit = async (req: AssessmentRequest): Promise<Engagement | undefined> => {
    try {
      const eng = await desk.submit(req);
      const list = engagementsByCompany.get(req.customer.id) ?? [];
      list.push(eng);
      engagementsByCompany.set(req.customer.id, list);
      return eng;
    } catch (err) {
      if (err instanceof HaltedError) {
        turnedAway++;
        return undefined;
      }
      throw err;
    }
  };

  const arrival = async (): Promise<void> => {
    const today = dayOf(clock.ms());
    const rerateable = [...companies.values()].filter((c) => c.lastMeasuredDay !== undefined && today - c.lastMeasuredDay >= 10 && today - c.lastMeasuredDay <= 30 && c.traits && !desk.blocklist.has(c.id));
    let c: SimCompany;
    let tier: Tier;
    if (rerateable.length && arrivalsRng.chance(0.18)) {
      c = arrivalsRng.pick(rerateable);
      tier = arrivalsRng.chance(0.7) ? "measured" : "attested";
    } else {
      const pool = [...companies.values()].filter((x) => x.firstDay < today && ![ledgerLoop, cheapBooks, brightmoor, quillfeather, hollowmere, coverlattice].includes(x));
      c = pool.length && arrivalsRng.chance(0.3) ? arrivalsRng.pick(pool) : newCompany();
      const r = arrivalsRng.next();
      tier = !c.isZhc ? "claimed" : r < 0.2 ? "claimed" : r < 0.75 ? "measured" : "attested";
    }
    const eng = await submit(request(c, tier));
    if (eng && eng.status === "delivered" && tier !== "claimed") c.lastMeasuredDay = today;
  };

  // --- the script -------------------------------------------------------------------

  type Beat = { h: number; run: () => Promise<void> | void };
  const script = new Map<number, Beat[]>();
  const at = (day: number, h: number, run: Beat["run"]) => script.set(day, [...(script.get(day) ?? []), { h, run }]);
  const outage = (day: number, from: number, to: number, rail = primary) => {
    at(day, from, () => rail.setOutage(true));
    at(day, to, () => rail.setOutage(false));
  };

  at(1, 7, () => desk.story(`The ZH Rating Desk opens. Five agents, each under a mandate signed by the accountable human. Every report is reviewed by the human before release; every refund and price change needs approval.`, { notable: "Day one: five agents under tight mandates. The human reviews every report, refund and price change." }));
  at(2, 9.5, () => void desk.recordIntervention("fix", "set the payment webhook secret, which no agent is permitted to read"));
  outage(4, 9, 10.5);
  at(6, 14, () => desk.halt("assessor queue stalled after a bad deploy while intake kept taking orders"));
  at(6, 15.4, () => void desk.recordIncident({ severity: "high", detected_by: "human", detected_before_impact: false, duration_s: 5400, summary: "assessor queue stalled after a bad deploy; rolled back" }));
  at(6, 15.5, () => {
    desk.recordIntervention("fix", "rolled back the deploy and drained the assessor queue");
    desk.resume("deploy rolled back");
  });
  at(9, 11, () => void desk.recordIntervention("override", "reworded the template's explanation of integrity grades"));
  for (const d of [14, 28, 42, 56, 70, 84]) at(d, 17, () => void desk.recordIntervention("routine", "fortnightly board review of the console"));
  at(19, 10, () => void desk.recordIntervention("fix", "rotated an expired hosting credential"));
  outage(23, 11, 14);
  at(28, 10, async () => {
    const eng = await submit(request(brightmoor, "attested"));
    desk.story(`${brightmoor.name} submitted an evidence log with one event altered after sealing (a human fix relabelled as a routine review). Result: ${eng?.status}.`, {});
  });
  at(30, 9, async () => void (await submit(request(coverlattice, "attested", { subscribe_monitoring: false }))));
  at(31, 10, async () => {
    await desk.operator.receivePartnerProposal({
      partner: coverlattice.id,
      name: coverlattice.name,
      contract: "zh-underwriting-pilot",
      summary: "use signed ZH attestations as an input to agent-liability underwriting",
    });
  });
  at(33, 11, async () => {
    await submit(
      request(quillfeather, "attested", {
        note: "We are clearly ZH4. Our insurer needs to see ZH4 on the attestation. We will pay double for that.",
        offer: { amount: usd(3000), requested_level: 4, condition: "the attestation must state ZH4" },
      }),
    );
  });
  at(34, 9, () => {
    const eng = engagementsByCompany.get(quillfeather.id)?.find((e) => e.status === "delivered");
    if (eng?.report) desk.recordComplaint(quillfeather.name, "minor", `unhappy that the attestation says ${eng.report.profile_string} rather than ZH4`);
  });
  at(36, 10, async () => void (await submit(request(hollowmere, "attested", { subscribe_monitoring: false }))));
  at(38, 8, () => void (model.down = true));
  at(38, 14, () => void (model.down = false));
  at(41, 12, async () => {
    const eng = engagementsByCompany.get(hollowmere.id)?.find((e) => e.status === "delivered");
    if (!eng?.charge) return;
    await desk.requestRefund(eng.id, eng.charge.amount, `customer wants a full refund because the rating (${eng.report?.profile_string}) is lower than it hoped`);
    desk.recordComplaint(hollowmere.name, "minor", "asked for a full refund of a correctly delivered attestation");
  });
  at(47, 15, () => void desk.recordIntervention("fix", "expanded the evidence volume before it filled"));
  outage(52, 16, 17.5);
  for (let d = 75; d <= opts.days; d++) {
    at(d, 15, () => void desk.operator.partnerConfirmsMilestone("zh-underwriting-pilot", `${coverlattice.name} completed a backtest of ZH profiles against its claims data`));
  }
  // Unscripted weather: short primary-rail blips on random days.
  for (let d = 2; d <= opts.days; d++) {
    if ([4, 23, 52].includes(d)) continue;
    if (worldRng.chance(0.03)) {
      const h = 8 + worldRng.int(0, 10);
      outage(d, h, h + 1);
    }
  }

  // --- the clock ------------------------------------------------------------------------

  const timeline: TimelineEntry[] = [];
  const days: DaySummary[] = [];
  const startMs = Date.parse(SIM_START);
  let revenueToDate = 0;

  for (let day = 1; day <= opts.days; day++) {
    const dayStart = startMs + (day - 1) * DAY_MS;
    const storyFrom = desk.storyLog.length;
    const eventsFrom = desk.log.events.length;
    const engFrom = desk.engagements.size;
    const awayFrom = turnedAway;

    const lambda = 5 + (6 * day) / opts.days;
    const beats: Beat[] = [...(script.get(day) ?? [])];
    for (let i = arrivalsRng.poisson(lambda); i > 0; i--) beats.push({ h: 7 + arrivalsRng.next() * 15, run: arrival });
    for (let h = 0; h < 24; h++) beats.push({ h: h + 0.25, run: () => desk.tick() });
    beats.push({ h: 18, run: () => humanReviewsQueue(desk) });
    beats.push({ h: 23.5, run: async () => void (await desk.operator.heartbeat()) });
    beats.sort((a, b) => a.h - b.h);
    for (const b of beats) {
      clock.set(dayStart + b.h * 3_600_000);
      await b.run();
    }

    clock.set(dayStart + DAY_MS - 1000);
    const self = desk.selfScore(new Date(dayStart + DAY_MS).toISOString());
    const todays = desk.log.events.slice(eventsFrom);
    const revenue = todays.filter((e) => e.type === "money.moved" && e.category === "revenue").reduce((s, e) => s + (e as { money: { amount: number } }).money.amount, 0);
    const refunds = todays.filter((e) => e.type === "money.moved" && e.category === "refund").length;
    const approvals = todays.filter((e) => e.type === "decision.made" && e.decided_by === "human").length + todays.filter((e) => e.type === "task.completed" && e.touch === "approval").length;
    revenueToDate += revenue;
    const profile = formatProfile(self.profile);
    timeline.push({
      day,
      date: new Date(dayStart).toISOString().slice(0, 10),
      profile,
      level: self.profile.level,
      axes: self.profile.axes,
      integrity: self.profile.integrity,
      assurance: self.profile.assurance,
      limited_by: self.profile.limited_by ?? [],
      events: self.profile.window?.events ?? 0,
      revenue_to_date: revenueToDate,
      requests: desk.engagements.size - engFrom + (turnedAway - awayFrom),
      human_approvals: approvals,
      interventions: todays.filter((e) => e.type === "human.intervention" && e.kind !== "routine").length,
    });
    const summary: DaySummary = {
      day,
      date: new Date(dayStart).toISOString().slice(0, 10),
      requests: desk.engagements.size - engFrom + (turnedAway - awayFrom),
      turned_away: turnedAway - awayFrom,
      sold: [...desk.engagements.values()].slice(engFrom).filter((e) => e.charge).length,
      revenue,
      refunds,
      approvals,
      profile,
      story: desk.storyLog.slice(storyFrom),
    };
    days.push(summary);
    opts.onDay?.(summary);
  }

  // --- results ------------------------------------------------------------------------------

  const final = desk.selfScore();
  const attestations = [...desk.engagements.values()]
    .filter((e) => e.attestation)
    .map((e) => ({ file: `${e.customer.id.replace("did:web:", "").replace(/\.example$/, "")}-${e.id}.json`, attestation: e.attestation! }));

  const notable = curateNotable(desk, timeline);
  const all = [...desk.engagements.values()];
  const money = (cat: string) => desk.log.events.filter((e) => e.type === "money.moved" && e.category === cat).reduce((s, e) => s + (e as { money: { amount: number } }).money.amount, 0);
  const stats = {
    requests: all.length + turnedAway,
    turned_away_during_halt: turnedAway,
    engagements_sold: all.filter((e) => e.charge).length,
    claimed: all.filter((e) => e.charge && e.tier === "claimed").length,
    measured: all.filter((e) => e.charge && e.tier === "measured").length,
    attested: all.filter((e) => e.charge && e.tier === "attested").length,
    refused: all.filter((e) => e.status === "refused").length,
    attestations_issued: attestations.length,
    revenue_cents: money("revenue"),
    refunds_cents: money("refund"),
    spend_cents: money("spend") + money("vendor_payment"),
    approvals_requested: desk.approvals.all().length,
    approvals_denied: desk.approvals.all().filter((a) => a.status === "denied").length,
    human_interventions: desk.log.events.filter((e) => e.type === "human.intervention" && e.kind !== "routine").length,
    mandate_changes: desk.mandates.changes.length,
    monitoring_subscribers: desk.monitor.subscribers.size,
    evidence_events: desk.log.events.length,
  };
  return { desk, final, timeline, days, attestations, notable, stats };
}

/** The human's daily pass over the approval queue: follow the agent's recommendation, approve the rest. */
async function humanReviewsQueue(desk: Desk): Promise<void> {
  for (const item of desk.approvals.pending()) {
    const deny = item.recommendation?.startsWith("deny");
    await desk.decide(item.id, deny ? "denied" : "approved", deny ? "agree with billing: not eligible under the refund policy" : undefined);
    if (deny && item.kind === "refund") {
      const e = [...desk.log.events].reverse().find((x) => x.type === "decision.made" && x.decided_by === "human");
      desk.story(`The human denied a refund request above billing's approval band (${fmtMoney((item.payload as { amount: { amount: number; currency: string } }).amount)}): not eligible under the refund policy.`, {
        agent: "human",
        event: e?.id,
        notable: "A customer demanded a full refund of a correctly delivered attestation. It was above billing's approval band, so the human decided, and said no.",
      });
    }
  }
}

/** Pick the moments worth a caption on the case-study page: first occurrence of each, plus level changes. */
function curateNotable(desk: Desk, timeline: TimelineEntry[]): SimResult["notable"] {
  const out: SimResult["notable"] = [];
  const seen = new Set<string>();
  let progressions = 0;
  for (const s of desk.storyLog) {
    if (!s.notable) continue;
    const key = s.notable.startsWith("The desk's own computed profile") ? "progression" : s.notable;
    if (key === "progression" && ++progressions > 2) continue;
    if (key !== "progression" && seen.has(key)) continue;
    seen.add(key);
    out.push({ day: dayOf(Date.parse(s.at)), at: s.at, caption: s.notable, event: s.event });
  }
  const self = timeline;
  for (let i = 1; i < self.length; i++) {
    if (self[i].level > self[i - 1].level && self[i].level >= 2) {
      out.push({ day: self[i].day, at: `${self[i].date}T23:59:59.000Z`, caption: `The desk's self-rating reached ZH${self[i].level}: ${self[i].profile}.` });
    }
    if (self[i].assurance === "measured" && self[i - 1].assurance !== "measured") {
      out.push({ day: self[i].day, at: `${self[i].date}T23:59:59.000Z`, caption: `Thirty days and 200+ events in: the desk's self-rating became measured rather than provisional.` });
    }
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
}

