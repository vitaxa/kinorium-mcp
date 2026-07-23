import { importJWK, jwtVerify, type JWK } from "jose";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";

export class AccessTokenVerifier {
  private readonly key: ReturnType<typeof importJWK>;

  constructor(
    private readonly issuer: string,
    private readonly resource: string,
    signingJwk: JWK,
  ) {
    const publicJwk = { ...signingJwk };
    delete publicJwk.d;
    delete publicJwk.p;
    delete publicJwk.q;
    delete publicJwk.dp;
    delete publicJwk.dq;
    delete publicJwk.qi;
    this.key = importJWK(publicJwk, String(publicJwk.alg ?? "RS256"));
  }

  async verify(token: string): Promise<AuthInfo> {
    const { payload } = await jwtVerify(token, await this.key, {
      issuer: this.issuer,
      audience: this.resource,
      algorithms: ["RS256"],
    });
    const scopes = typeof payload.scope === "string" ? payload.scope.split(" ").filter(Boolean) : [];
    const clientId = typeof payload.client_id === "string" ? payload.client_id : String(payload.azp ?? "unknown");
    return {
      token,
      clientId,
      scopes,
      ...(typeof payload.exp === "number" ? { expiresAt: payload.exp } : {}),
      resource: new URL(this.resource),
      extra: { sub: payload.sub ?? "" },
    };
  }
}

export function bearerToken(header: string | string[] | undefined): string | undefined {
  if (typeof header !== "string") return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match?.[1];
}
