import Provider, { errors, type Configuration } from "oidc-provider";
import type { DatabaseHandle } from "../db/database.js";
import type { AppConfig } from "../config.js";
import { createSqliteOidcAdapter } from "./sqlite-adapter.js";

export function createOAuthProvider(config: AppConfig, database: DatabaseHandle): Provider {
  if (!config.oauthSigningJwk) throw new Error("OAUTH_SIGNING_JWK or OAUTH_SIGNING_KEY_FILE is required");
  if (!config.sessionSecret) throw new Error("SESSION_SECRET or SESSION_SECRET_FILE is required");
  const signingJwk = JSON.parse(config.oauthSigningJwk) as Record<string, unknown>;
  const kid = String(signingJwk.kid ?? "kinorium-mcp-signing-key");

  const oidcConfig = {
    adapter: createSqliteOidcAdapter(database.sqlite, {
      validateClient: isAllowedChatGptClient,
      maxClients: 10,
    }),
    jwks: { keys: [signingJwk] },
    cookies: {
      keys: [config.sessionSecret],
      long: { secure: config.nodeEnv === "production", httpOnly: true, sameSite: "lax", signed: true },
      short: { secure: config.nodeEnv === "production", httpOnly: true, sameSite: "lax", signed: true },
    },
    claims: { openid: ["sub"], profile: ["preferred_username"] },
    scopes: ["openid", "offline_access", "kinorium:read", "kinorium:sync"],
    responseTypes: ["code"],
    grantTypes: ["authorization_code", "refresh_token"],
    clientAuthMethods: ["none"],
    pkce: { required: () => true },
    rotateRefreshToken: true,
    issueRefreshToken: (_ctx, client, code) => shouldIssueRefreshToken(client, code),
    expiresWithSession: () => false,
    ttl: {
      AccessToken: 10 * 60,
      AuthorizationCode: 2 * 60,
      RefreshToken: 30 * 24 * 60 * 60,
      Interaction: 10 * 60,
      Session: 8 * 60 * 60,
    },
    routes: {
      authorization: "/oauth/authorize",
      token: "/oauth/token",
      registration: "/oauth/register",
      revocation: "/oauth/revoke",
      jwks: "/oauth/jwks.json",
      end_session: "/oauth/logout",
      introspection: "/oauth/introspect",
      userinfo: "/oauth/userinfo",
      device_authorization: "/oauth/device",
      code_verification: "/oauth/device/verify",
      pushed_authorization_request: "/oauth/par",
      backchannel_authentication: "/oauth/backchannel",
    },
    features: {
      devInteractions: { enabled: false },
      registration: { enabled: true, initialAccessToken: false, issueRegistrationAccessToken: false },
      registrationManagement: { enabled: false },
      revocation: { enabled: true },
      introspection: { enabled: false },
      userinfo: { enabled: false },
      resourceIndicators: {
        enabled: true,
        defaultResource: () => config.mcpResourceUrl,
        useGrantedResource: () => true,
        getResourceServerInfo: (_ctx, resourceIndicator) => {
          if (!isAcceptedMcpResource(resourceIndicator, config.publicBaseUrl, config.mcpResourceUrl)) {
            throw new errors.InvalidTarget("Unknown resource");
          }
          return {
            scope: "kinorium:read kinorium:sync",
            audience: config.mcpResourceUrl,
            accessTokenFormat: "jwt",
            accessTokenTTL: 10 * 60,
            jwt: { sign: { alg: "RS256", kid } },
          };
        },
      },
    },
    interactions: { url: (_ctx, interaction) => `/interaction/${interaction.uid}` },
    findAccount: async (_ctx, sub) => {
      const account = await database.db.selectFrom("accounts").select(["id", "username"]).where("id", "=", sub).executeTakeFirst();
      if (!account) return undefined;
      return {
        accountId: account.id,
        async claims() {
          return { sub: account.id, preferred_username: account.username };
        },
      };
    },
    extraTokenClaims: (_ctx, token) => ({ client_id: token.clientId }),
    discovery: {
      client_id_metadata_document_supported: false,
      token_endpoint_auth_methods_supported: ["none"],
      code_challenge_methods_supported: ["S256"],
    },
  } as Configuration;

  const provider = new Provider(config.publicBaseUrl, oidcConfig);
  provider.proxy = true;
  return provider;
}

export function canonicalMcpResource(
  requestedResource: string | null,
  publicBaseUrl: string,
  mcpResourceUrl: string,
): string | undefined {
  if (requestedResource === null) return publicBaseUrl;
  return isAcceptedMcpResource(requestedResource, publicBaseUrl, mcpResourceUrl) ? requestedResource : undefined;
}

function isAcceptedMcpResource(resource: string, publicBaseUrl: string, mcpResourceUrl: string): boolean {
  return resource === mcpResourceUrl || resource === publicBaseUrl;
}

export function isAllowedChatGptClient(metadata: Record<string, unknown>): boolean {
  const redirectUris = Array.isArray(metadata.redirect_uris)
    ? metadata.redirect_uris.filter((value): value is string => typeof value === "string")
    : [];
  const grantTypes = Array.isArray(metadata.grant_types) ? metadata.grant_types : ["authorization_code"];
  const responseTypes = Array.isArray(metadata.response_types) ? metadata.response_types : ["code"];
  return metadata.token_endpoint_auth_method === "none"
    && redirectUris.length > 0
    && redirectUris.every(isAllowedChatGptRedirect)
    && grantTypes.every((value) => value === "authorization_code" || value === "refresh_token")
    && responseTypes.length === 1
    && responseTypes[0] === "code";
}

export function isAllowedChatGptRedirect(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:"
      && url.hostname === "chatgpt.com"
      && (url.pathname.startsWith("/connector/oauth/") || url.pathname === "/connector_platform_oauth_redirect");
  } catch {
    return false;
  }
}

export function shouldIssueRefreshToken(
  client: { grantTypeAllowed(grantType: string): boolean; applicationType?: string; clientAuthMethod?: string },
  code: { scopes: Set<string> },
): boolean {
  if (!client.grantTypeAllowed("refresh_token")) return false;
  return code.scopes.has("offline_access")
    || (client.applicationType === "web" && client.clientAuthMethod === "none");
}
