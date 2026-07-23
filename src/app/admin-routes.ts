import argon2 from "argon2";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { DatabaseHandle } from "../db/database.js";
import type { AppConfig } from "../config.js";
import type { AccountRepository } from "../repositories/account-repository.js";
import type { SyncJobRepository } from "../repositories/sync-job-repository.js";
import { AdminSessionManager, type AdminSession } from "../auth/admin-session.js";
import { assertSameOrigin } from "../auth/form-origin.js";
import { BrowserServiceClient, BrowserServiceError } from "../browser/client.js";
import { newId, randomToken, safeEqual, sha256 } from "../shared/ids.js";

const cookieName = "kinorium_admin";
const browserCookieName = "kinorium_browser";

export async function registerAdminRoutes(
  app: FastifyInstance,
  config: AppConfig,
  database: DatabaseHandle,
  accounts: AccountRepository,
  syncJobs: SyncJobRepository,
): Promise<void> {
  if (!config.sessionSecret) throw new Error("SESSION_SECRET is required");
  const sessions = new AdminSessionManager(config.sessionSecret, `${config.publicBaseUrl}/admin`);
  const browser = new BrowserServiceClient(config);

  app.get("/admin/login", async (_request, reply) => reply.type("text/html").send(adminPage("<h1>Kinorium MCP</h1>" + loginForm())));
  app.post<{ Body: { username?: string; password?: string } }>("/admin/login", {
    config: { rateLimit: { max: 5, timeWindow: "1 minute" } },
  }, async (request, reply) => {
    assertSameOrigin(request, config.publicBaseUrl);
    const account = await accounts.findByUsername(request.body.username ?? "");
    const valid = account ? await argon2.verify(account.password_hash, request.body.password ?? "") : false;
    if (!account || !valid) return reply.code(401).type("text/html").send(adminPage("<h1>Invalid credentials</h1>" + loginForm()));
    const created = await sessions.create(account.id, account.username);
    reply.setCookie(cookieName, created.token, {
      path: "/", httpOnly: true, secure: config.nodeEnv === "production", sameSite: "strict", maxAge: 8 * 60 * 60,
    });
    return reply.redirect("/admin");
  });

  app.get("/admin", async (request, reply) => {
    const session = await requireAdmin(request, sessions);
    if (!session) return reply.redirect("/admin/login");
    const profile = await accounts.getSingleProfile();
    const latestJob = profile ? await syncJobs.latest(profile.id) : undefined;
    return reply.type("text/html").send(adminPage(`
      <h1>Kinorium MCP</h1><p>Signed in as <strong>${escapeHtml(session.username)}</strong></p>
      <dl><dt>Kinorium</dt><dd>${escapeHtml(profile?.connection_state ?? "not configured")}</dd><dt>Profile</dt><dd>${escapeHtml(profile?.profile_url ?? "—")}</dd><dt>Last sync</dt><dd>${escapeHtml(profile?.last_successful_sync_at ?? "—")}</dd><dt>Latest job</dt><dd>${escapeHtml(latestJob ? `${latestJob.mode}: ${latestJob.status}${latestJob.error_message ? ` — ${latestJob.error_message}` : ""}` : "—")}</dd></dl>
      <form method="post" action="/admin/sync"><input type="hidden" name="csrf" value="${session.csrf}"><label>Sync mode<select name="mode"><option value="incremental">Incremental</option><option value="full_reconcile">Full reconcile</option><option value="enrich_missing">Enrich missing</option></select></label><button>Sync now</button></form>
      <form method="post" action="/admin/kinorium/connect"><input type="hidden" name="csrf" value="${session.csrf}"><button>Connect or reconnect Kinorium</button></form>
      <form method="post" action="/admin/logout"><input type="hidden" name="csrf" value="${session.csrf}"><button class="secondary">Sign out</button></form>
    `));
  });

  app.post<{ Body: { csrf?: string; mode?: string } }>("/admin/sync", async (request, reply) => {
    const session = await requireAdmin(request, sessions);
    requireCsrf(session, request.body.csrf);
    if (!session) return reply.code(401).send({ error: "unauthorized" });
    const mode = request.body.mode;
    if (mode !== "incremental" && mode !== "full_reconcile" && mode !== "enrich_missing") {
      return reply.code(400).send({ error: "invalid_sync_mode" });
    }
    const profile = await accounts.getSingleProfile();
    if (!profile?.kinorium_user_id) return reply.code(409).send({ error: "kinorium_not_connected" });
    await syncJobs.enqueue(profile.id, mode, `admin:${session.accountId}`);
    return reply.redirect("/admin");
  });

  app.post<{ Body: { csrf?: string } }>("/admin/logout", async (request, reply) => {
    const session = await requireAdmin(request, sessions);
    requireCsrf(session, request.body.csrf);
    reply.clearCookie(cookieName, { path: "/" });
    return reply.redirect("/admin/login");
  });

  app.post<{ Body: { csrf?: string } }>("/admin/kinorium/connect", async (request, reply) => {
    const session = await requireAdmin(request, sessions);
    requireCsrf(session, request.body.csrf);
    if (!session) return reply.code(401).send({ error: "unauthorized" });
    const now = new Date().toISOString();
    await database.db.updateTable("browser_sessions").set({ status: "expired", completed_at: now })
      .where("account_id", "=", session.accountId)
      .where("status", "=", "active")
      .execute();
    const id = newId();
    const token = randomToken(32);
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
    await database.db.insertInto("browser_sessions").values({
      id, account_id: session.accountId, token_hash: sha256(token), status: "active", expires_at: expiresAt, completed_at: null,
    }).execute();
    try {
      await browser.start();
    } catch (error) {
      await database.db.updateTable("browser_sessions").set({ status: "failed", completed_at: new Date().toISOString() })
        .where("id", "=", id)
        .execute();
      throw error;
    }
    reply.setCookie(browserCookieName, token, {
      path: "/admin/kinorium", httpOnly: true, secure: config.nodeEnv === "production", sameSite: "strict", maxAge: 15 * 60,
    });
    return reply.redirect(`/admin/kinorium/session/${id}`);
  });

  app.get<{ Params: { id: string } }>("/admin/kinorium/session/:id", async (request, reply) => {
    const session = await requireAdmin(request, sessions);
    if (!session) return reply.redirect("/admin/login");
    const rawToken = request.cookies[browserCookieName] ?? "";
    const browserSession = await validBrowserSession(database, request.params.id, rawToken, session.accountId);
    if (!browserSession) return reply.code(403).type("text/html").send(adminPage("<h1>Browser session expired</h1>"));
    const websockifyPath = `${config.browserPublicPath.replace(/^\//, "")}/websockify?id=${browserSession.id}`;
    const viewer = `${config.browserPublicPath}/vnc.html?autoconnect=1&resize=scale&id=${browserSession.id}&path=${encodeURIComponent(websockifyPath)}`;
    return reply.type("text/html").send(adminPage(`
      <h1>Sign in to Kinorium</h1><p>Enter credentials, CAPTCHA, and 2FA directly in Kinorium. Then press Done.</p>
      <iframe title="Kinorium browser" src="${viewer}" style="width:100%;height:70vh;border:1px solid #444"></iframe>
      <form method="post" action="/admin/kinorium/session/${browserSession.id}/complete">
        <input type="hidden" name="csrf" value="${session.csrf}"><button>Done</button>
      </form>
    `));
  });

  app.post<{ Params: { id: string }; Body: { csrf?: string } }>("/admin/kinorium/session/:id/complete", async (request, reply) => {
    const session = await requireAdmin(request, sessions);
    requireCsrf(session, request.body.csrf);
    if (!session) return reply.code(401).send({ error: "unauthorized" });
    const browserSession = await validBrowserSession(database, request.params.id, request.cookies[browserCookieName], session.accountId);
    if (!browserSession) return reply.code(403).send({ error: "browser_session_expired" });
    let identity;
    try {
      identity = await browser.complete();
    } catch (error) {
      if (error instanceof BrowserServiceError && error.status === 409) {
        const message = error.code === "kinorium_login_not_detected"
          ? "Kinorium still reports this browser as signed out. Complete any Kinorium registration or onboarding step, verify that your profile is visible, and press Done again."
          : "The Kinorium browser session could not be verified. Return to the browser and try again.";
        return reply.code(409).type("text/html").send(adminPage(`
          <h1>Kinorium sign-in is not complete</h1><p>${escapeHtml(message)}</p>
          <p><a href="/admin/kinorium/session/${encodeURIComponent(browserSession.id)}">Return to the Kinorium browser</a></p>
        `));
      }
      throw error;
    }
    const now = new Date().toISOString();
    await database.db.transaction().execute(async (trx) => {
      await trx.updateTable("profiles").set({
        kinorium_user_id: identity.kinorium_user_id,
        display_name: identity.display_name,
        profile_url: identity.profile_url,
        connection_state: "connected",
        updated_at: now,
      }).where("account_id", "=", session.accountId).execute();
      await trx.updateTable("browser_sessions").set({ status: "completed", completed_at: now }).where("id", "=", browserSession.id).execute();
    });
    const profile = await accounts.getSingleProfile();
    if (profile) await syncJobs.enqueue(profile.id, "full_reconcile", `admin:${session.accountId}`);
    reply.clearCookie(browserCookieName, { path: "/admin/kinorium" });
    return reply.redirect("/admin");
  });

  app.get("/admin/browser-auth", async (request, reply) => {
    const session = await requireAdmin(request, sessions);
    const forwardedUri = typeof request.headers["x-forwarded-uri"] === "string" ? request.headers["x-forwarded-uri"] : "";
    const forwarded = new URL(forwardedUri || "/", config.publicBaseUrl);
    const id = forwarded.searchParams.get("id") ?? undefined;
    const token = request.cookies[browserCookieName];
    if (!session || !token) return reply.code(401).send();
    const browserSession = id
      ? await validBrowserSession(database, id, token, session.accountId)
      : await validBrowserSessionByToken(database, token, session.accountId);
    return browserSession ? reply.code(204).send() : reply.code(403).send();
  });
}

async function requireAdmin(request: FastifyRequest, sessions: AdminSessionManager): Promise<AdminSession | undefined> {
  return sessions.verify(request.cookies[cookieName]);
}

function requireCsrf(session: AdminSession | undefined, supplied: string | undefined): void {
  if (!session || !supplied || !safeEqual(session.csrf, supplied)) throw new Error("Invalid CSRF token");
}

async function validBrowserSession(database: DatabaseHandle, id: string, token: string | undefined, accountId: string) {
  if (!token) return undefined;
  const row = await database.db.selectFrom("browser_sessions").selectAll()
    .where("id", "=", id).where("account_id", "=", accountId).where("status", "=", "active").executeTakeFirst();
  if (!row || row.expires_at <= new Date().toISOString() || !safeEqual(row.token_hash, sha256(token))) return undefined;
  return row;
}

async function validBrowserSessionByToken(database: DatabaseHandle, token: string, accountId: string) {
  const rows = await database.db.selectFrom("browser_sessions").selectAll()
    .where("account_id", "=", accountId).where("status", "=", "active")
    .where("expires_at", ">", new Date().toISOString()).execute();
  return rows.find((row) => safeEqual(row.token_hash, sha256(token)));
}

function loginForm(): string {
  return `<form method="post" action="/admin/login"><label>Username<input name="username" autocomplete="username" required></label><label>Password<input type="password" name="password" autocomplete="current-password" required></label><button>Sign in</button></form>`;
}

function adminPage(content: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Kinorium MCP</title><style>body{font:16px system-ui;background:#0b0b0b;color:#f4f4f4;max-width:70rem;margin:3rem auto;padding:0 1rem}label{display:block;margin:1rem 0}input,select{display:block;padding:.7rem;width:min(28rem,100%);box-sizing:border-box}button{padding:.7rem 1rem;border:0;border-radius:.35rem;margin:.5rem .5rem .5rem 0}.secondary{background:#444;color:#fff}a{color:#9cf}dt{font-weight:700;margin-top:.7rem}dd{margin-left:0}</style></head><body>${content}</body></html>`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character] ?? character);
}
