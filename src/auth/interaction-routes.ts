import argon2 from "argon2";
import Provider, { errors } from "oidc-provider";
import type { FastifyInstance } from "fastify";
import type { AppConfig } from "../config.js";
import type { AccountRepository } from "../repositories/account-repository.js";
import { assertSameOrigin } from "./form-origin.js";

export async function registerInteractionRoutes(app: FastifyInstance, provider: Provider, accounts: AccountRepository, config: AppConfig): Promise<void> {
  app.get<{ Params: { uid: string } }>("/interaction/:uid", async (request, reply) => {
    const details = await provider.interactionDetails(request.raw, reply.raw);
    const client = await provider.Client.find(String(details.params.client_id));
    const prompt = details.prompt.name;
    reply.type("text/html; charset=utf-8");
    return reply.send(page(`
      <h1>${prompt === "login" ? "Sign in" : "Authorize ChatGPT"}</h1>
      <p>Application: <strong>${escapeHtml(String(client?.clientName ?? client?.clientId ?? "ChatGPT"))}</strong></p>
      ${prompt === "login" ? loginForm(details.uid) : consentForm(details.uid, details.prompt.details)}
    `));
  });

  app.post<{ Params: { uid: string }; Body: { username?: string; password?: string } }>("/interaction/:uid/login", {
    config: { rateLimit: { max: 5, timeWindow: "1 minute" } },
  }, async (request, reply) => {
    assertSameOrigin(request, config.publicBaseUrl);
    const username = request.body.username ?? "";
    const account = await accounts.findByUsername(username);
    const passwordValid = account ? await argon2.verify(account.password_hash, request.body.password ?? "") : false;
    if (!account || !passwordValid) {
      return reply.code(401).type("text/html").send(page("<h1>Invalid credentials</h1><p>Return to ChatGPT and try again.</p>"));
    }
    await provider.interactionFinished(request.raw, reply.raw, {
      login: { accountId: account.id, remember: false, amr: ["pwd"] },
    }, { mergeWithLastSubmission: false });
    return reply.hijack();
  });

  app.post<{ Params: { uid: string } }>("/interaction/:uid/confirm", async (request, reply) => {
    assertSameOrigin(request, config.publicBaseUrl);
    try {
      const details = await provider.interactionDetails(request.raw, reply.raw);
      let grant = details.grantId ? await provider.Grant.find(details.grantId) : undefined;
      if (!grant) grant = new provider.Grant({ accountId: details.session?.accountId, clientId: String(details.params.client_id) });
      const missingScopes = details.prompt.details.missingOIDCScope;
      if (Array.isArray(missingScopes)) grant.addOIDCScope(missingScopes.join(" "));
      const missingResourceScopes = details.prompt.details.missingResourceScopes as Record<string, string[]> | undefined;
      if (missingResourceScopes) {
        for (const [resource, scopes] of Object.entries(missingResourceScopes)) grant.addResourceScope(resource, scopes.join(" "));
      }
      const grantId = await grant.save();
      await provider.interactionFinished(request.raw, reply.raw, { consent: { grantId } }, { mergeWithLastSubmission: true });
      return reply.hijack();
    } catch (error) {
      if (error instanceof errors.SessionNotFound) {
        return reply.type("text/html; charset=utf-8").send(page(
          "<h1>Authorization already submitted</h1><p>This authorization request has already been processed. Return to ChatGPT.</p>",
        ));
      }
      throw error;
    }
  });

  app.post<{ Params: { uid: string } }>("/interaction/:uid/abort", async (request, reply) => {
    assertSameOrigin(request, config.publicBaseUrl);
    await provider.interactionFinished(request.raw, reply.raw, {
      error: "access_denied",
      error_description: "The administrator denied access",
    }, { mergeWithLastSubmission: false });
    return reply.hijack();
  });
}

function loginForm(uid: string): string {
  return `<form method="post" action="/interaction/${encodeURIComponent(uid)}/login">
    <label>Username<input name="username" autocomplete="username" required></label>
    <label>Password<input type="password" name="password" autocomplete="current-password" required></label>
    <button type="submit">Sign in</button>
  </form>`;
}

function consentForm(uid: string, details: Record<string, unknown>): string {
  const scopes = [
    ...(Array.isArray(details.missingOIDCScope) ? details.missingOIDCScope : []),
    ...Object.values((details.missingResourceScopes ?? {}) as Record<string, string[]>).flat(),
  ];
  return `<p>Requested permissions: <code>${escapeHtml(scopes.join(" "))}</code></p>
    <form method="post" action="/interaction/${encodeURIComponent(uid)}/confirm"><button type="submit">Allow</button></form>
    <form method="post" action="/interaction/${encodeURIComponent(uid)}/abort"><button class="secondary" type="submit">Deny</button></form>`;
}

function page(content: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Kinorium MCP authorization</title><style>
  body{font:16px system-ui;max-width:32rem;margin:4rem auto;padding:0 1rem;background:#101010;color:#f5f5f5}label{display:block;margin:1rem 0}input{display:block;width:100%;box-sizing:border-box;padding:.7rem;margin-top:.35rem}button{padding:.7rem 1.2rem;margin:.4rem .4rem .4rem 0;background:#fff;color:#111;border:0;border-radius:.35rem}.secondary{background:#444;color:#fff}code{overflow-wrap:anywhere}
  </style></head><body>${content}</body></html>`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character] ?? character);
}
