import type { FastifyRequest } from "fastify";

export function assertSameOrigin(request: FastifyRequest, expectedOrigin: string): void {
  const expected = parseOrigin(expectedOrigin);
  const originHeader = request.headers.origin;
  const origin = typeof originHeader === "string" && originHeader !== "null"
    ? parseOrigin(originHeader)
    : undefined;

  if (origin) {
    if (origin !== expected) forbidden();
    return;
  }

  const refererHeader = request.headers.referer;
  const referer = typeof refererHeader === "string" ? parseOrigin(refererHeader) : undefined;
  if (referer) {
    if (referer !== expected) forbidden();
    return;
  }

  // Some embedded browsers intentionally serialize a trustworthy same-origin
  // form submission as `Origin: null`. Fetch Metadata is supplied by Chromium
  // independently and gives us a safe fallback without weakening production.
  if (request.headers["sec-fetch-site"] === "same-origin") return;
  forbidden();
}

function parseOrigin(value: string): string | undefined {
  try {
    return new URL(value).origin;
  } catch {
    return undefined;
  }
}

function forbidden(): never {
  throw Object.assign(new Error("Invalid form origin"), { statusCode: 403 });
}
