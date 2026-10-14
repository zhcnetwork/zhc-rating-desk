// Ed25519 keys.
//  - The validator key signs attestations; its public half is in the manifest's `validator_keys`.
//  - Signing keys sign mandates: the accountable human's (every grant and every widening), and those of
//    agents that delegate part of their own authority (today only the assessor, which delegates to the
//    monitor). Their public halves are in the manifest's `signing_keys`, so anyone can verify a mandate.
// The simulation derives every key from the seed, so a run is reproducible. The live server keeps its keys
// in the data directory (gitignored, mode 600).
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ACCOUNTABLE_HUMAN, type AgentId } from "./config.ts";

export interface IssuerKeys {
  privateKey: KeyObject;
  publicKeyPem: string;
  /** Short key id: first 16 hex chars of sha256(SPKI PEM). */
  kid: string;
}

/** Keys that sign mandates. `holder` ids are the issuer ids used in mandates. */
export interface SigningKeys {
  /** The accountable human (`human:accountable`): signs launch mandates and every widening. */
  human: IssuerKeys;
  /** Agents that delegate authority (`agent:<id>`). */
  agents: Partial<Record<AgentId, IssuerKeys>>;
}

/** Agents that issue mandates to other agents. */
export const DELEGATING_AGENTS: readonly AgentId[] = ["assessor"];

const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

function wrap(privateKey: KeyObject): IssuerKeys {
  const publicKeyPem = createPublicKey(privateKey).export({ type: "spki", format: "pem" }).toString();
  return { privateKey, publicKeyPem, kid: createHash("sha256").update(publicKeyPem).digest("hex").slice(0, 16) };
}

function derived(label: string): IssuerKeys {
  const raw = createHash("sha256").update(label).digest();
  return wrap(createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, raw]), format: "der", type: "pkcs8" }));
}

/** Deterministic validator key for the simulation. Never use a derived key for anything real. */
export function simulationKeys(seed: number): IssuerKeys {
  return derived(`zh-rating-desk/simulation-issuer/${seed}`);
}

/** Deterministic mandate-signing keys for the simulation: the human's and each delegating agent's. */
export function simulationSigningKeys(seed: number): SigningKeys {
  const agents: SigningKeys["agents"] = {};
  for (const a of DELEGATING_AGENTS) agents[a] = derived(`zh-rating-desk/simulation-signer/agent:${a}/${seed}`);
  return { human: derived(`zh-rating-desk/simulation-signer/${ACCOUNTABLE_HUMAN}/${seed}`), agents };
}

/** Load a key from disk, creating it on first start. The file is gitignored and written with mode 600. */
export function loadOrCreateKeys(path: string): IssuerKeys {
  if (existsSync(path)) return wrap(createPrivateKey(readFileSync(path, "utf8")));
  const { privateKey } = generateKeyPairSync("ed25519");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, privateKey.export({ type: "pkcs8", format: "pem" }).toString(), { mode: 0o600 });
  return wrap(privateKey);
}

export const signingKeyFile = (holder: string) => `signing-key-${holder.replace(/[^a-z0-9]+/gi, "-")}.pem`;

/**
 * Live signing keys, one file per holder in the data directory. In a production deployment the human's key
 * would stay with the human (a hardware key or wallet) and the approval tool would return a signature; here it
 * is a file next to the evidence log, which is good enough for a reference harness and says so.
 */
export function loadOrCreateSigningKeys(dataDir: string): SigningKeys {
  const agents: SigningKeys["agents"] = {};
  for (const a of DELEGATING_AGENTS) agents[a] = loadOrCreateKeys(join(dataDir, signingKeyFile(`agent:${a}`)));
  return { human: loadOrCreateKeys(join(dataDir, signingKeyFile(ACCOUNTABLE_HUMAN))), agents };
}

/** Write keys where `loadOrCreateSigningKeys` will find them (the simulation does this so `pnpm start` can resume its run). */
export function writeSigningKeys(dataDir: string, keys: SigningKeys): void {
  const pem = (k: IssuerKeys) => k.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  writeFileSync(join(dataDir, signingKeyFile(ACCOUNTABLE_HUMAN)), pem(keys.human), { mode: 0o600 });
  for (const [a, k] of Object.entries(keys.agents)) if (k) writeFileSync(join(dataDir, signingKeyFile(`agent:${a}`)), pem(k), { mode: 0o600 });
}
