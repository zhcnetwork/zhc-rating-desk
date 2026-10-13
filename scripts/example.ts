// Send two example requests to a running desk (`pnpm start` in another terminal):
// a claimed assessment from questionnaire answers, and a measured one from a generated evidence log.
//   pnpm example            (uses http://127.0.0.1:8787, or DESK_URL)
import { Rng } from "../src/rng.ts";
import { archetype, generateEvidence, manifestFor } from "../sim/customers.ts";

const base = process.env.DESK_URL || `http://127.0.0.1:${process.env.PORT || 8787}`;
const post = async (body: unknown) => {
  const res = await fetch(`${base}/v0.2/assessments`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as { engagement?: { id: string; status: string; reason?: string; report?: { profile_string: string; narrative: string }; pending_approval?: string } } };
};

const claimed = await post({
  customer: { id: "did:web:tidewell-studio.example", name: "Tidewell Studio (example)" },
  tier: "claimed",
  answers: { O: 2, D: 2, F: 1, R: 2, N: 0, S: 1, I1: 3, I2: 3, I3: 3 },
});
console.log("claimed:", claimed.status, claimed.body.engagement?.status, claimed.body.engagement?.report?.profile_string ?? claimed.body.engagement?.pending_approval ?? "");

const rng = new Rng(7);
const traits = archetype(3, rng);
const id = "did:web:kestrel-freight.example";
const events = generateEvidence(id, traits, Date.now() - 60_000, 45, rng);
const measured = await post({
  customer: { id, name: "Kestrel Freight (example)", manifest: manifestFor(id, "Kestrel Freight (example)", traits) },
  tier: "measured",
  evidence_jsonl: events.map((e) => JSON.stringify(e)).join("\n"),
});
console.log("measured:", measured.status, measured.body.engagement?.status, measured.body.engagement?.report?.profile_string ?? measured.body.engagement?.pending_approval ?? "");
console.log(`\nAt launch every report waits for the human. See the queue with \`node scripts/approve.ts list\`, then \`pnpm approve <id>\`.`);
console.log(`Console: ${base}/   Self-profile: ${base}/v0.2/profile`);

