import { createServer as createHttpServer } from "node:http";
import Fastify from "fastify";
import cookie from "@fastify/cookie";
import formbody from "@fastify/formbody";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import { loadConfig } from "../config.js";
import { openDatabase } from "../db/database.js";
import { AccountRepository } from "../repositories/account-repository.js";
import { SyncJobRepository } from "../repositories/sync-job-repository.js";
import { LibraryRepository } from "../repositories/library-repository.js";
import { RecommendationRepository } from "../repositories/recommendation-repository.js";
import { TargetedEnrichmentRepository } from "../repositories/targeted-enrichment-repository.js";
import { canonicalMcpResource, createOAuthProvider } from "../auth/oauth-provider.js";
import { AccessTokenVerifier } from "../auth/token-verifier.js";
import { registerInteractionRoutes } from "../auth/interaction-routes.js";
import { registerAdminRoutes } from "./admin-routes.js";
import { createMcpServer } from "../mcp/server.js";
import { registerMcpHttpRoutes } from "./mcp-http.js";

const config = loadConfig();
const database = openDatabase(config.databasePath);
const accounts = new AccountRepository(database.db);
const syncJobs = new SyncJobRepository(database.db);
const library = new LibraryRepository(database.sqlite);
const recommendations = new RecommendationRepository(database.sqlite);
const targetedEnrichment = new TargetedEnrichmentRepository(database.sqlite);
const provider = createOAuthProvider(config, database);
const signingJwk = JSON.parse(config.oauthSigningJwk ?? "{}") as Record<string, unknown>;
const tokenVerifier = new AccessTokenVerifier(config.publicBaseUrl, config.mcpResourceUrl, signingJwk);

const app = Fastify({
  logger: { level: config.logLevel, redact: ["req.headers.authorization", "req.headers.cookie", "res.headers.set-cookie"] },
  trustProxy: true,
  bodyLimit: 1024 * 1024,
});
provider.on("authorization.success", () => app.log.info("OAuth authorization succeeded"));
provider.on("authorization.error", (_ctx, error) => {
  app.log.warn({ oauthError: error.error, description: error.error_description }, "OAuth authorization failed");
});
provider.on("grant.success", (ctx) => {
  const body = ctx.body && typeof ctx.body === "object" ? ctx.body as Record<string, unknown> : {};
  app.log.info({
    responseFields: Object.entries(body).filter(([, value]) => value !== undefined).map(([key]) => key).sort(),
    hasAccessToken: typeof body.access_token === "string" && body.access_token.length > 0,
    hasRefreshToken: typeof body.refresh_token === "string" && body.refresh_token.length > 0,
    hasIdToken: typeof body.id_token === "string" && body.id_token.length > 0,
    tokenType: typeof body.token_type === "string" ? body.token_type : null,
    scope: typeof body.scope === "string" ? body.scope : null,
  }, "OAuth token grant succeeded");
});
provider.on("grant.error", (_ctx, error) => {
  app.log.warn({ oauthError: error.error, description: error.error_description }, "OAuth token grant failed");
});
provider.on("server_error", (_ctx, error) => {
  app.log.error({ oauthError: error.name, description: error.message }, "OAuth provider failed");
});
await app.register(cookie);
await app.register(formbody);
await app.register(rateLimit, { global: false });
await app.register(helmet, {
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      frameSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
    },
  },
});

app.get("/healthz", async () => ({ ok: true }));
app.get("/readyz", async (_request, reply) => {
  try {
    database.sqlite.prepare("SELECT 1").get();
    return { ok: true, admin_bootstrapped: Boolean(await accounts.findByUsername(config.adminUsername)) };
  } catch (error) {
    return reply.code(503).send({ ok: false, error: String(error) });
  }
});

await registerInteractionRoutes(app, provider, accounts, config);
await registerAdminRoutes(app, config, database, accounts, syncJobs);
await registerMcpHttpRoutes(app, {
  publicBaseUrl: config.publicBaseUrl,
  mcpResourceUrl: config.mcpResourceUrl,
  verifyToken: (token) => tokenVerifier.verify(token),
  createServer: () => createMcpServer({
    library,
    recommendations,
    targetedEnrichment,
    syncJobs,
    resourceMetadataUrl: `${config.publicBaseUrl}/.well-known/oauth-protected-resource/mcp`,
  }),
});

app.setErrorHandler((error, request, reply) => {
  request.log.error({ err: error }, "request failed");
  const typed = error as Error & { statusCode?: number };
  const status = typed.statusCode && typed.statusCode >= 400 ? typed.statusCode : 500;
  void reply.code(status).send({ error: status === 500 ? "internal_error" : typed.name, message: status === 500 ? "Request failed" : typed.message });
});

const registrationAttempts = new Map<string, number[]>();
const oauthCallback = provider.callback();
const authServer = createHttpServer((request, response) => {
  const url = new URL(request.url ?? "/", config.publicBaseUrl);
  const startedAt = performance.now();
  response.once("finish", () => {
    app.log.info({
      method: request.method,
      path: url.pathname,
      statusCode: response.statusCode,
      responseTime: performance.now() - startedAt,
    }, "OAuth request completed");
  });
  if (request.method === "POST" && url.pathname === "/oauth/register") {
    const ip = request.socket.remoteAddress ?? "unknown";
    const now = Date.now();
    const recent = (registrationAttempts.get(ip) ?? []).filter((timestamp) => now - timestamp < 60 * 60 * 1000);
    if (recent.length >= 5) {
      response.writeHead(429, { "content-type": "application/json", "retry-after": "3600" });
      response.end(JSON.stringify({ error: "rate_limited" }));
      return;
    }
    recent.push(now);
    registrationAttempts.set(ip, recent);
  }
  if (request.method === "GET" && url.pathname === "/oauth/authorize") {
    let normalized = false;
    // ChatGPT may reuse an ID token from an earlier development-app link during
    // reauthorization. The hint is optional and stale hints must not prevent a
    // fresh admin login + consent flow.
    if (url.searchParams.has("id_token_hint")) {
      url.searchParams.delete("id_token_hint");
      normalized = true;
      app.log.info("ignoring optional OAuth id_token_hint during reauthorization");
    }
    const requestedResource = url.searchParams.get("resource");
    const canonicalResource = canonicalMcpResource(requestedResource, config.publicBaseUrl, config.mcpResourceUrl);
    if (!canonicalResource) {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "invalid_target", error_description: "Unknown MCP resource" }));
      return;
    }
    if (requestedResource !== canonicalResource) {
      app.log.info({ requestedResource, canonicalResource }, "normalizing legacy OAuth resource parameter");
      url.searchParams.set("resource", canonicalResource);
      normalized = true;
    }
    if (normalized) request.url = `${url.pathname}${url.search}`;
  }
  oauthCallback(request, response);
});

await Promise.all([
  app.listen({ host: config.host, port: config.port }),
  new Promise<void>((resolve) => authServer.listen(config.authPort, config.host, resolve)),
]);
app.log.info({ appPort: config.port, authPort: config.authPort }, "Kinorium MCP started");

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    void Promise.all([
      app.close(),
      new Promise<void>((resolve, reject) => authServer.close((error) => error ? reject(error) : resolve())),
      database.close(),
    ]).finally(() => process.exit(0));
  });
}
