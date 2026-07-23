import { afterEach, describe, expect, it, vi } from "vitest";
import { BrowserServiceClient, BrowserServiceError } from "../src/browser/client.js";
import { loadConfig } from "../src/config.js";

afterEach(() => vi.unstubAllGlobals());

describe("BrowserServiceClient", () => {
  it("sends a valid JSON body to Fastify POST endpoints", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    const config = loadConfig({
      NODE_ENV: "test",
      INTERNAL_BROWSER_TOKEN: "t".repeat(32),
      BROWSER_SERVICE_URL: "http://browser:3001",
    });

    await new BrowserServiceClient(config).start();

    expect(fetchMock).toHaveBeenCalledWith("http://browser:3001/session/start", expect.objectContaining({
      method: "POST",
      body: "{}",
      headers: expect.objectContaining({ "content-type": "application/json" }),
    }));
  });

  it("preserves a structured browser service error", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
      JSON.stringify({ error: "kinorium_login_not_detected" }),
      { status: 409, headers: { "content-type": "application/json" } },
    )));
    const config = loadConfig({
      NODE_ENV: "test",
      INTERNAL_BROWSER_TOKEN: "t".repeat(32),
      BROWSER_SERVICE_URL: "http://browser:3001",
    });

    const error = await new BrowserServiceClient(config).complete().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BrowserServiceError);
    expect(error).toMatchObject({ status: 409, code: "kinorium_login_not_detected" });
  });
});
