import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { exportJWK, generateKeyPair } from "jose";

const directory = process.argv[2] ?? "/secrets";
const paths = {
  signingKey: join(directory, "oauth_signing_jwk"),
  sessionSecret: join(directory, "session_secret"),
  browserToken: join(directory, "internal_browser_token"),
};

mkdirSync(directory, { recursive: true, mode: 0o700 });
const existing = Object.values(paths).filter(existsSync);
if (existing.length > 0) {
  throw new Error(`Refusing to overwrite existing secret files: ${existing.join(", ")}`);
}

const { privateKey } = await generateKeyPair("RS256", { extractable: true });
const jwk = await exportJWK(privateKey);
Object.assign(jwk, { use: "sig", alg: "RS256", kid: `kinorium-${Date.now()}` });

writeFileSync(paths.signingKey, JSON.stringify(jwk), { encoding: "utf8", mode: 0o600, flag: "wx" });
writeFileSync(paths.sessionSecret, randomBytes(48).toString("base64url"), { encoding: "utf8", mode: 0o600, flag: "wx" });
writeFileSync(paths.browserToken, randomBytes(48).toString("base64url"), { encoding: "utf8", mode: 0o600, flag: "wx" });
process.stdout.write(`Created three secret files in ${directory}\n`);
