import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSimulation } from "../sim/world.ts";
import { mandateKeyResolver, parseJSONL, score, validatorKeyResolver, verifyAttestation, verifyChain, verifyMandate, type Attestation, type Mandate, type ScoreReport } from "../src/zhc.ts";
import type { DeskManifest } from "../src/manifest.ts";
import { HARNESS_NOTICE } from "../src/config.ts";

test("the simulation is deterministic: same seed, same evidence head", async () => {
  const a = await runSimulation({ seed: 7, days: 20 });
  const b = await runSimulation({ seed: 7, days: 20 });
  const c = await runSimulation({ seed: 8, days: 20 });
  assert.equal(a.desk.log.head, b.desk.log.head);
  assert.equal(a.desk.log.events.length, b.desk.log.events.length);
  assert.notEqual(a.desk.log.head, c.desk.log.head);
});

test("pnpm demo: the published self-profile equals score() re-run from out/evidence.jsonl, with an explicit asOf", () => {
  const out = mkdtempSync(join(tmpdir(), "zhc-desk-"));
  execFileSync(process.execPath, ["sim/run.ts", "--quiet"], { env: { ...process.env, ZHC_OUT_DIR: out, ZHC_SEED: "42", ZHC_SIM_DAYS: "90" }, stdio: "pipe" });

  const events = parseJSONL(readFileSync(join(out, "evidence.jsonl"), "utf8"));
  const manifest = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")) as DeskManifest;
  const published = JSON.parse(readFileSync(join(out, "profile.json"), "utf8")) as ScoreReport;
  const chain = verifyChain(events);
  assert.equal(chain.ok, true);
  const asOf = published.profile.window!.to;
  assert.equal(asOf, "2026-09-29T00:00:00.000Z", "the final score is as of the end of the last simulated day");
  const rescored = JSON.parse(JSON.stringify(score(events, manifest, { asOf, chainVerified: chain.ok })));
  assert.deepEqual(rescored, published);
  assert.equal(published.profile.method, "zhc-score/0.2.1");
  assert.equal(published.profile.assurance, "measured", "a validator must not attest itself; the self-score is at most measured");

  // Every attestation verifies with the validator key resolved from the desk's manifest; none relies on an
  // embedded key, and a mandate-signing key never verifies an attestation.
  const resolveKey = validatorKeyResolver(manifest);
  const files = readdirSync(join(out, "attestations"));
  assert.ok(files.length > 0);
  for (const f of files) {
    const a = JSON.parse(readFileSync(join(out, "attestations", f), "utf8")) as Attestation;
    assert.equal(a.public_key, undefined, f);
    assert.equal(a.payload.kid, manifest.validator_keys[0].id, f);
    assert.match(a.payload.manifest_sha256 ?? "", /^[0-9a-f]{64}$/, f);
    assert.deepEqual([a.payload.independence?.common_control, a.payload.independence?.fee_depends_on_outcome], [false, false], f);
    assert.deepEqual(verifyAttestation(a, { resolveKey, now: a.payload.issued_at }), { ok: true }, f);
    assert.equal(verifyAttestation(a, { resolveKey: () => undefined, now: a.payload.issued_at }).ok, false, "no trusted key, no verification");
  }

  // Every mandate version verifies against the mandate-signing keys the manifest publishes, and not against its
  // validator key.
  const mandates = JSON.parse(readFileSync(join(out, "mandates.json"), "utf8")) as { versions: Mandate[] };
  assert.ok(mandates.versions.length > 5);
  for (const m of mandates.versions) {
    assert.deepEqual(verifyMandate(m, mandateKeyResolver(manifest)), { ok: true }, m.id);
    assert.equal(verifyMandate(m, resolveKey).ok, false, `${m.id}: the validator key is not a mandate key`);
  }
  assert.ok(mandates.versions.some((m) => m.supersedes), "widenings are new, signed versions");

  // Widenings came from the human's signature; the desk's own score only ever proposed them.
  const changes = events.filter((e) => e.type === "mandate.changed");
  assert.ok(changes.some((e) => e.type === "mandate.changed" && e.change === "widened" && e.cause === "issuer"));
  assert.ok(!changes.some((e) => e.type === "mandate.changed" && e.change === "widened" && e.cause === "progression"));
  // Incidents are opened at detection and every resolution points at its opening.
  const opened = new Set(events.filter((e) => e.type === "incident.opened").map((e) => e.id));
  const resolved = events.filter((e) => e.type === "incident.resolved");
  assert.ok(resolved.length > 0);
  for (const r of resolved) assert.ok(r.type === "incident.resolved" && r.incident && opened.has(r.incident), r.id);
  // The monitoring launch was evaluated by the stated test, not assumed to be an improvement.
  const change = events.find((e) => e.type === "process.changed");
  assert.ok(change?.type === "process.changed" && change.evaluated === true && change.outcome !== undefined);

  const snapshot = JSON.parse(readFileSync(join(out, "site-snapshot.json"), "utf8"));
  assert.equal(snapshot.final.evidence_head, chain.head);
  assert.equal(snapshot.timeline.length, 90);
  assert.match(snapshot.final.profile_string, /^ZH\d·[ABCDU] \[O\d D\d F\d R\d\] N\d S\d measured$/);
  assert.match(snapshot.final.human_involvement, /^\d+ human approvals in \d+ sessions, \d+ rescues/);
  assert.match(snapshot.positioning, /issuer-pays/);
  assert.match(snapshot.scenario.note, /not evidence/);
  const story = readFileSync(join(out, "story.md"), "utf8");
  assert.match(story, /human approvals in \d+ sessions, \d+ rescues/);
  assert.doesNotMatch(story.replace(HARNESS_NOTICE, ""), /AI officer/, "roles are described as rule-based software, except where the notice says what they are not");
  assert.match(story, /after checking its published rating/);
  const sha = (p: string) => createHash("sha256").update(readFileSync(join(out, p))).digest("hex");
  assert.ok(sha("state.json") && sha("reservations.json"), "state and reservations are written so `pnpm start` can resume the run");
});
