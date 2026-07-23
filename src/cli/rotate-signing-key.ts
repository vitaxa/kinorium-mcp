import { writeFileSync } from "node:fs";
import { generateKeyPair, exportJWK } from "jose";

const output = process.argv[2];
if (!output) throw new Error("Usage: npm run rotate-signing-key -- /secure/path/oauth_signing_jwk");
const { privateKey } = await generateKeyPair("RS256", { extractable: true });
const jwk = await exportJWK(privateKey);
Object.assign(jwk, { use: "sig", alg: "RS256", kid: `kinorium-${Date.now()}` });
writeFileSync(output, JSON.stringify(jwk), { encoding: "utf8", mode: 0o600, flag: "wx" });
process.stdout.write(`Created ${output}\n`);
