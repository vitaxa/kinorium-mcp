import { SignJWT, jwtVerify } from "jose";
import { randomToken } from "../shared/ids.js";

export interface AdminSession {
  accountId: string;
  username: string;
  csrf: string;
}

export class AdminSessionManager {
  private readonly key: Uint8Array;

  constructor(secret: string, private readonly issuer: string) {
    this.key = new TextEncoder().encode(secret);
  }

  async create(accountId: string, username: string): Promise<{ token: string; csrf: string }> {
    const csrf = randomToken(24);
    const token = await new SignJWT({ username, csrf })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(this.issuer)
      .setSubject(accountId)
      .setIssuedAt()
      .setExpirationTime("8h")
      .sign(this.key);
    return { token, csrf };
  }

  async verify(token: string | undefined): Promise<AdminSession | undefined> {
    if (!token) return undefined;
    try {
      const { payload } = await jwtVerify(token, this.key, { issuer: this.issuer, algorithms: ["HS256"] });
      if (!payload.sub || typeof payload.username !== "string" || typeof payload.csrf !== "string") return undefined;
      return { accountId: payload.sub, username: payload.username, csrf: payload.csrf };
    } catch {
      return undefined;
    }
  }
}
