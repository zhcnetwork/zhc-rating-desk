import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSimulation } from "../sim/world.ts";
import { parseJSONL, score, verifyAttestation, verifyChain, type Attestation, type ScoreReport } from "../src/zhc.ts";
import type { DeskManifest } from "../src/manifest.ts";

test("the simulation is deterministic: same seed, same evidence head", async () => {
  const a = await runSimulation({ seed: 7, days: 20 });
  const b = await runSimulation({ seed: 7, days: 20 });
  const c = await runSimulation({ seed: 8, days: 20 });
  assert.equal(a.desk.log.head, b.desk.log.head);
  assert.equal(a.desk.log.events.length, b.desk.log.events.length);
  assert.notEqual(a.desk.log.head, c.desk.log.head);
});

test("pnpm demo: the published self-profile equals score() re-run from out/evidence.jsonl from scratch", () => {
  const out = mkdtempSync(join(tmpdir(), "zhc-desk-"));
  execFileSync(process.execPath, ["sim/run.ts", "--quiet"], { env: { ...process.env, ZHC_OUT_DIR: out, ZHC_SEED: "42", ZHC_SIM_DAYS: "90" }, stdio: "pipe" });

  const events = parseJSONL(readFileSync(join(out, "evidence.jsonl"), "utf8"));
  const manifest = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")) as DeskManifest;
  const published = JSON.parse(readFileSync(join(out, "profile.json"), "utf8")) as ScoreReport;
  const chain = verifyChain(events);
  assert.equal(chain.ok, true);
  const rescored = JSON.parse(JSON.stringify(score(events, manifest, { chainVerified: chain.ok })));
  assert.deepEqual(rescored, published);
  assert.equal(published.profile.assurance, "measured", "a validator must not attest itself; the self-score is at most measured");

  // Every attestation verifies against the key published in the desk's manifest.
  const files = readdirSync(join(out, "attestations"));
  assert.ok(files.length > 0);
  for (const f of files) {
    const a = JSON.parse(readFileSync(join(out, "attestations", f), "utf8")) as Attestation;
    assert.deepEqual(verifyAttestation(a, { publicKeyPem: manifest.validator_keys[0].public_key_pem, now: a.payload.issued_at }), { ok: true }, f);
  }

  const snapshot = JSON.parse(readFileSync(join(out, "site-snapshot.json"), "utf8"));
  assert.equal(snapshot.final.evidence_head, chain.head);
  assert.equal(snapshot.timeline.length, 90);
});
