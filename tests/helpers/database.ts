import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openDatabase, type DatabaseHandle } from "../../src/db/database.js";

export function temporaryDatabase(): { database: DatabaseHandle; cleanup(): Promise<void> } {
  const directory = mkdtempSync(join(tmpdir(), "kinorium-mcp-test-"));
  const database = openDatabase(join(directory, "test.sqlite"));
  return {
    database,
    async cleanup() {
      await database.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
