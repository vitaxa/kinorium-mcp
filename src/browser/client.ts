import type { AppConfig } from "../config.js";

export interface BrowserConnectionResult {
  kinorium_user_id: string;
  display_name: string | null;
  profile_url: string;
}

export class BrowserServiceError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "BrowserServiceError";
  }
}

export class BrowserServiceClient {
  constructor(private readonly config: AppConfig) {}

  async start(): Promise<void> {
    await this.request("/session/start", { method: "POST", body: "{}" });
  }

  async complete(): Promise<BrowserConnectionResult> {
    return this.request<BrowserConnectionResult>("/session/complete", { method: "POST", body: "{}" });
  }

  async stop(): Promise<void> {
    await this.request("/session/stop", { method: "POST", body: "{}" });
  }

  private async request<T = void>(path: string, init: RequestInit): Promise<T> {
    if (!this.config.internalBrowserToken) throw new Error("INTERNAL_BROWSER_TOKEN is required");
    const response = await fetch(`${this.config.browserServiceUrl}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${this.config.internalBrowserToken}`, "content-type": "application/json" },
    });
    if (!response.ok) {
      const body = await response.text();
      let code = "browser_service_error";
      try {
        const parsed = JSON.parse(body) as { error?: unknown };
        if (typeof parsed.error === "string") code = parsed.error;
      } catch {
        // Keep the generic code for a non-JSON upstream response.
      }
      throw new BrowserServiceError(response.status, code, `Browser service returned ${response.status}: ${body}`);
    }
    if (response.status === 204) return undefined as T;
    return response.json() as Promise<T>;
  }
}
