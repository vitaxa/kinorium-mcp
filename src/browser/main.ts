import { chmodSync, mkdirSync, readFileSync } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { chromium } from "playwright";
import Fastify from "fastify";
import { safeEqual } from "../shared/ids.js";
import { clearStaleChromiumLocks } from "./profile-locks.js";

const port = Number(process.env.BROWSER_PORT ?? 3001);
const profileDir = process.env.BROWSER_PROFILE_DIR ?? "/browser-data/profile";
const authStatePath = process.env.BROWSER_AUTH_STATE_PATH ?? "/browser-data/auth-state.json";
const kinoriumBaseUrl = (process.env.KINORIUM_BASE_URL ?? "https://ru.kinorium.com").replace(/\/$/, "");
const chromiumExecutable = process.env.CHROMIUM_EXECUTABLE_PATH ?? "/usr/bin/chromium";
const cdpUrl = "http://127.0.0.1:9222";
const internalToken = process.env.INTERNAL_BROWSER_TOKEN ?? readDockerSecret("/run/secrets/internal_browser_token");
if (!internalToken) throw new Error("INTERNAL_BROWSER_TOKEN is required");
mkdirSync(profileDir, { recursive: true, mode: 0o700 });
process.umask(0o077);

let browserProcess: ChildProcess | undefined;
let expirationTimer: NodeJS.Timeout | undefined;
const app = Fastify({ logger: true });
app.addHook("onRequest", async (request, reply) => {
  if (request.url === "/healthz") return;
  const token = request.headers.authorization?.replace(/^Bearer\s+/i, "") ?? "";
  if (!safeEqual(token, internalToken)) return reply.code(401).send({ error: "unauthorized" });
});

app.get("/healthz", async () => ({ ok: true, active: isBrowserRunning() }));
app.post("/session/start", async (_request, reply) => {
  if (!isBrowserRunning()) await startManualBrowser();
  renewExpiration();
  return reply.code(204).send();
});

app.post("/session/complete", async (_request, reply) => {
  if (!isBrowserRunning()) return reply.code(409).send({ error: "browser_not_running" });
  const identity = await detectKinoriumIdentity();
  await stopManualBrowser();
  if (!identity) {
    await startManualBrowser();
    renewExpiration();
    return reply.code(409).send({ error: "kinorium_login_not_detected" });
  }
  clearExpiration();
  return { kinorium_user_id: identity.id, display_name: identity.name, profile_url: identity.url };
});

app.post("/session/stop", async (_request, reply) => {
  clearExpiration();
  await stopManualBrowser();
  return reply.code(204).send();
});

await app.listen({ host: "0.0.0.0", port });

function readDockerSecret(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return undefined;
  }
}

function isBrowserRunning(): boolean {
  return Boolean(browserProcess && browserProcess.exitCode === null && !browserProcess.killed);
}

async function startManualBrowser(): Promise<void> {
  clearStaleChromiumLocks(profileDir);
  const child = spawn(chromiumExecutable, [
    `--user-data-dir=${profileDir}`,
    "--no-sandbox",
    "--disable-dev-shm-usage",
    "--no-first-run",
    "--no-default-browser-check",
    "--password-store=basic",
    "--remote-debugging-address=127.0.0.1",
    "--remote-debugging-port=9222",
    "--start-maximized",
    `--lang=ru-RU`,
    kinoriumBaseUrl,
  ], {
    env: { ...process.env, DISPLAY: process.env.DISPLAY ?? ":99" },
    stdio: "ignore",
  });
  browserProcess = child;
  child.once("exit", () => {
    if (browserProcess === child) browserProcess = undefined;
  });
  await delay(1_500);
  if (!isBrowserRunning()) throw new Error("System Chromium exited before the login session was ready");
  await waitForCdp();
}

async function stopManualBrowser(): Promise<void> {
  const active = browserProcess;
  browserProcess = undefined;
  if (!active || active.exitCode !== null) return;
  active.kill("SIGTERM");
  const exited = await Promise.race([
    new Promise<boolean>((resolve) => active.once("exit", () => resolve(true))),
    delay(10_000).then(() => false),
  ]);
  if (!exited && active.exitCode === null) active.kill("SIGKILL");
}

async function detectKinoriumIdentity(): Promise<{ id: string; name: string | null; url: string } | null> {
  const browser = await chromium.connectOverCDP(cdpUrl);
  try {
    const context = browser.contexts()[0];
    if (!context) return null;
    const page = [...context.pages()].reverse().find((candidate) => {
      try {
        return new URL(candidate.url()).hostname.endsWith("kinorium.com");
      } catch {
        return false;
      }
    });
    if (!page) return null;
    const id = await page.evaluate(() => {
      const value = (window as typeof window & { USER_ID?: string | number }).USER_ID;
      return value === undefined || value === null ? "" : String(value);
    });
    if (!/^\d+$/.test(id)) return null;
    const profileUrl = `${kinoriumBaseUrl}/user/${encodeURIComponent(id)}/`;
    const profilePath = `/user/${id}/`;
    const linkedName = await page.locator(`a[href="${profilePath}"][title]`).first().getAttribute("title").catch(() => null);
    const pageTitle = await page.title().catch(() => "");
    const titleName = pageTitle.split(" - ")[0]?.trim();
    const name = linkedName?.trim() || (titleName && titleName !== "Кинориум" ? titleName : null);
    await context.storageState({ path: authStatePath });
    chmodSync(authStatePath, 0o600);
    return { id, name: name?.trim() || null, url: profileUrl };
  } finally {
    await browser.close();
  }
}

async function waitForCdp(): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const response = await fetch(`${cdpUrl}/json/version`);
      if (response.ok) return;
    } catch {
      // Chromium is still starting.
    }
    await delay(100);
  }
  throw new Error("Chromium CDP endpoint did not become ready");
}

function renewExpiration(): void {
  clearExpiration();
  expirationTimer = setTimeout(() => { void stopManualBrowser(); }, 15 * 60 * 1000);
}

function clearExpiration(): void {
  if (expirationTimer) clearTimeout(expirationTimer);
  expirationTimer = undefined;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
