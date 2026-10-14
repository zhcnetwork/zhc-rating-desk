// Shared fixtures: an in-memory desk on a simulated clock, and customer evidence from the sim generator.
import { SimClock } from "../src/clock.ts";
import { Desk, type DeskOptions } from "../src/desk.ts";
import { simulationKeys, simulationSigningKeys } from "../src/keys.ts";
import { SimulatedRail } from "../src/rails/simulated.ts";
import { Rng } from "../src/rng.ts";
import { archetype, generateEvidence, manifestFor } from "../sim/customers.ts";
import type { AssessmentRequest } from "../src/types.ts";
import type { ZHCEvent, ZHLevel } from "../src/zhc.ts";

export const T0 = "2026-07-01T00:00:00.000Z";

export function testDesk(extra: Partial<DeskOptions> = {}) {
  const clock = new SimClock(T0);
  clock.advance(3600);
  const primary = new SimulatedRail("simulated-primary");
  const backup = new SimulatedRail("simulated-backup");
  let n = 0;
  const desk = new Desk({
    clock,
    rails: [primary, backup],
    keys: simulationKeys(1),
    signers: simulationSigningKeys(1),
    launchedAt: T0,
    tokens: () => `test-token-${++n}`,
    ...extra,
  });
  return { desk, clock, primary, backup };
}

export function customerEvidence(slug: string, level: ZHLevel, endMs: number, days = 45) {
  const rng = new Rng(level * 1000 + slug.length);
  const traits = archetype(level, rng);
  const id = `did:web:${slug}.example`;
  return { id, traits, manifest: manifestFor(id, slug, traits), events: generateEvidence(id, traits, endMs, days, rng) };
}

export const jsonl = (events: ZHCEvent[]) => events.map((e) => JSON.stringify(e)).join("\n") + "\n";

export function measuredRequest(slug: string, level: ZHLevel, endMs: number, extra: Partial<AssessmentRequest> = {}): { req: AssessmentRequest; events: ZHCEvent[] } {
  const c = customerEvidence(slug, level, endMs);
  return { req: { customer: { id: c.id, name: slug, manifest: c.manifest }, tier: "measured", evidence_jsonl: jsonl(c.events), ...extra }, events: c.events };
}

export const last = <T extends ZHCEvent["type"]>(desk: Desk, type: T) =>
  [...desk.log.events].reverse().find((e) => e.type === type) as Extract<ZHCEvent, { type: T }> | undefined;
export const count = (desk: Desk, type: ZHCEvent["type"]) => desk.log.events.filter((e) => e.type === type).length;
