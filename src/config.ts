import { readFileSync } from "node:fs";
import { z } from "zod";

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  HOST: z.string().default("0.0.0.0"),
  PORT: z.coerce.number().int().positive().default(3000),
  AUTH_PORT: z.coerce.number().int().positive().default(3002),
  PUBLIC_BASE_URL: z.string().url().default("http://localhost:3000"),
  MCP_RESOURCE_URL: z.string().url().optional(),
  DATABASE_PATH: z.string().default("./data/kinorium.sqlite"),
  OAUTH_SIGNING_KEY_FILE: z.string().optional(),
  OAUTH_SIGNING_JWK: z.string().optional(),
  SESSION_SECRET_FILE: z.string().optional(),
  SESSION_SECRET: z.string().min(32).optional(),
  INTERNAL_BROWSER_TOKEN_FILE: z.string().optional(),
  INTERNAL_BROWSER_TOKEN: z.string().min(32).optional(),
  ADMIN_USERNAME: z.string().min(1).default("admin"),
  KINORIUM_BASE_URL: z.string().url().default("https://ru.kinorium.com"),
  BROWSER_SERVICE_URL: z.string().url().default("http://localhost:3001"),
  BROWSER_PUBLIC_PATH: z.string().default("/admin/kinorium/browser"),
  SYNC_INTERVAL_HOURS: z.coerce.number().positive().default(6),
  SYNC_JITTER_MINUTES: z.coerce.number().nonnegative().default(30),
  SYNC_DETAIL_DAILY_LIMIT: z.coerce.number().int().positive().default(100),
  SYNC_RECOMMENDATION_DETAIL_DAILY_LIMIT: z.coerce.number().int().positive().default(50),
  LOG_LEVEL: z.string().default("info"),
});

function secretFrom(file: string | undefined, inline: string | undefined): string | undefined {
  if (inline) return inline;
  if (!file) return undefined;
  return readFileSync(file, "utf8").trim();
}

export interface AppConfig {
  nodeEnv: "development" | "test" | "production";
  host: string;
  port: number;
  authPort: number;
  publicBaseUrl: string;
  mcpResourceUrl: string;
  databasePath: string;
  oauthSigningJwk?: string;
  sessionSecret?: string;
  internalBrowserToken?: string;
  adminUsername: string;
  kinoriumBaseUrl: string;
  browserServiceUrl: string;
  browserPublicPath: string;
  syncIntervalHours: number;
  syncJitterMinutes: number;
  syncDetailDailyLimit: number;
  syncRecommendationDetailDailyLimit: number;
  logLevel: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.parse(env);
  const publicBaseUrl = parsed.PUBLIC_BASE_URL.replace(/\/$/, "");
  return {
    nodeEnv: parsed.NODE_ENV,
    host: parsed.HOST,
    port: parsed.PORT,
    authPort: parsed.AUTH_PORT,
    publicBaseUrl,
    mcpResourceUrl: (parsed.MCP_RESOURCE_URL ?? publicBaseUrl).replace(/\/$/, ""),
    databasePath: parsed.DATABASE_PATH,
    oauthSigningJwk: secretFrom(parsed.OAUTH_SIGNING_KEY_FILE, parsed.OAUTH_SIGNING_JWK),
    sessionSecret: secretFrom(parsed.SESSION_SECRET_FILE, parsed.SESSION_SECRET),
    internalBrowserToken: secretFrom(parsed.INTERNAL_BROWSER_TOKEN_FILE, parsed.INTERNAL_BROWSER_TOKEN),
    adminUsername: parsed.ADMIN_USERNAME,
    kinoriumBaseUrl: parsed.KINORIUM_BASE_URL.replace(/\/$/, ""),
    browserServiceUrl: parsed.BROWSER_SERVICE_URL.replace(/\/$/, ""),
    browserPublicPath: parsed.BROWSER_PUBLIC_PATH,
    syncIntervalHours: parsed.SYNC_INTERVAL_HOURS,
    syncJitterMinutes: parsed.SYNC_JITTER_MINUTES,
    syncDetailDailyLimit: parsed.SYNC_DETAIL_DAILY_LIMIT,
    syncRecommendationDetailDailyLimit: parsed.SYNC_RECOMMENDATION_DETAIL_DAILY_LIMIT,
    logLevel: parsed.LOG_LEVEL,
  };
}
