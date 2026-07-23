import { afterEach, describe, expect, it } from "vitest";
import { exportJWK, generateKeyPair, importJWK, SignJWT } from "jose";
import { createSqliteOidcAdapter } from "../src/auth/sqlite-adapter.js";
import { canonicalMcpResource, isAllowedChatGptClient, isAllowedChatGptRedirect, shouldIssueRefreshToken } from "../src/auth/oauth-provider.js";
import { AccessTokenVerifier } from "../src/auth/token-verifier.js";
import { temporaryDatabase } from "./helpers/database.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()?.(); });

describe("OAuth security", () => {
  it("canonicalizes only missing or same-server legacy resource indicators", () => {
    const base = "https://mcp.example";
    const resource = `${base}/mcp`;
    expect(canonicalMcpResource(null, base, resource)).toBe(base);
    expect(canonicalMcpResource(base, base, resource)).toBe(base);
    expect(canonicalMcpResource(resource, base, resource)).toBe(resource);
    expect(canonicalMcpResource("https://evil.example/mcp", base, resource)).toBeUndefined();
  });

  it("allows only ChatGPT OAuth callback URLs", () => {
    expect(isAllowedChatGptRedirect("https://chatgpt.com/connector/oauth/example")).toBe(true);
    expect(isAllowedChatGptRedirect("https://chatgpt.com.evil.test/connector/oauth/example")).toBe(false);
    expect(isAllowedChatGptRedirect("https://evil.test/connector/oauth/example")).toBe(false);
    expect(isAllowedChatGptRedirect("http://chatgpt.com/connector/oauth/example")).toBe(false);
  });

  it("allows only public authorization-code DCR clients", () => {
    expect(isAllowedChatGptClient({
      redirect_uris: ["https://chatgpt.com/connector/oauth/callback"],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    })).toBe(true);
    expect(isAllowedChatGptClient({
      redirect_uris: ["https://chatgpt.com/connector/oauth/callback"],
      token_endpoint_auth_method: "client_secret_basic",
      grant_types: ["authorization_code"],
      response_types: ["code"],
    })).toBe(false);
  });

  it("issues rotating refresh tokens to the public ChatGPT client without requiring offline_access", () => {
    const client = {
      grantTypeAllowed: (grantType: string) => grantType === "refresh_token",
      applicationType: "web",
      clientAuthMethod: "none",
    };
    expect(shouldIssueRefreshToken(client, { scopes: new Set(["openid", "kinorium:read"]) })).toBe(true);
    expect(shouldIssueRefreshToken({ ...client, clientAuthMethod: "client_secret_basic" }, { scopes: new Set(["openid"]) })).toBe(false);
    expect(shouldIssueRefreshToken({ ...client, grantTypeAllowed: () => false }, { scopes: new Set(["offline_access"]) })).toBe(false);
  });

  it("rejects forbidden DCR metadata before it reaches SQLite", async () => {
    const temporary = temporaryDatabase();
    cleanups.push(temporary.cleanup);
    const Adapter = createSqliteOidcAdapter(temporary.database.sqlite, {
      validateClient: isAllowedChatGptClient,
      maxClients: 10,
    });
    const clients = new Adapter("Client");
    await expect(clients.upsert("evil", {
      redirect_uris: ["https://evil.test/callback"],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code"],
      response_types: ["code"],
    }, 0)).rejects.toMatchObject({ status: 400, error: "invalid_redirect_uri" });
    expect(await clients.find("evil")).toBeUndefined();
  });

  it("persists, consumes, and revokes provider records", async () => {
    const temporary = temporaryDatabase();
    cleanups.push(temporary.cleanup);
    const Adapter = createSqliteOidcAdapter(temporary.database.sqlite);
    const adapter = new Adapter("AuthorizationCode");
    await adapter.upsert("code", { grantId: "grant", accountId: "account" }, 60);
    expect(await adapter.find("code")).toMatchObject({ grantId: "grant", accountId: "account" });
    await adapter.consume("code");
    expect((await adapter.find("code"))?.consumed).toBeTypeOf("number");
    await adapter.revokeByGrantId("grant");
    expect(await adapter.find("code")).toBeUndefined();
  });

  it("verifies issuer, resource audience, expiry, and scopes", async () => {
    const { privateKey } = await generateKeyPair("RS256", { extractable: true });
    const privateJwk = await exportJWK(privateKey);
    const key = await importJWK(privateJwk, "RS256");
    const token = await new SignJWT({ scope: "kinorium:read kinorium:sync", client_id: "chatgpt", sub: "admin" })
      .setProtectedHeader({ alg: "RS256" }).setIssuer("https://mcp.example").setAudience("https://mcp.example")
      .setIssuedAt().setExpirationTime("10m").sign(key);
    const verifier = new AccessTokenVerifier("https://mcp.example", "https://mcp.example", privateJwk);
    const auth = await verifier.verify(token);
    expect(auth.scopes).toEqual(["kinorium:read", "kinorium:sync"]);
    expect(auth.clientId).toBe("chatgpt");
    await expect(new AccessTokenVerifier("https://other.example", "https://mcp.example", privateJwk).verify(token)).rejects.toThrow();
  });
});
