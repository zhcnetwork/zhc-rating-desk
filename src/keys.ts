// The desk's Ed25519 validator key. It signs attestations; its public half is published in the manifest.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface IssuerKeys {
  privateKey: KeyObject;
  publicKeyPem: string;
  /** Short key id: first 16 hex chars of sha256(SPKI PEM). */
  kid: string;
}

const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

function wrap(privateKey: KeyObject): IssuerKeys {
  const publicKeyPem = createPublicKey(privateKey).export({ type: "spki", format: "pem" }).toString();
  return { privateKey, publicKeyPem, kid: createHash("sha256").update(publicKeyPem).digest("hex").slice(0, 16) };
}

/** Deterministic key for the simulation. Never use a derived key for anything real. */
export function simulationKeys(seed: number): IssuerKeys {
  const raw = createHash("sha256").update(`zh-rating-desk/simulation-issuer/${seed}`).digest();
  return wrap(createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, raw]), format: "der", type: "pkcs8" }));
}

/** Load the live key from disk, creating it on first start. The file is gitignored. */
export function loadOrCreateKeys(path: string): IssuerKeys {
  if (existsSync(path)) return wrap(createPrivateKey(readFileSync(path, "utf8")));
  const { privateKey } = generateKeyPairSync("ed25519");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, privateKey.export({ type: "pkcs8", format: "pem" }).toString(), { mode: 0o600 });
  return wrap(privateKey);
}
