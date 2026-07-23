export interface CursorPayload {
  offset: number;
}

export function encodeCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ offset }), "utf8").toString("base64url");
}

export function decodeCursor(cursor: string | undefined): number {
  if (!cursor) return 0;
  try {
    const value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Partial<CursorPayload>;
    if (!Number.isInteger(value.offset) || (value.offset ?? -1) < 0) throw new Error("invalid offset");
    return value.offset ?? 0;
  } catch {
    throw new Error("Invalid pagination cursor");
  }
}

export function clampLimit(limit: number | undefined, defaultLimit = 20): number {
  return Math.max(1, Math.min(50, limit ?? defaultLimit));
}
