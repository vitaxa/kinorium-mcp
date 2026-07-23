import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { clearStaleChromiumLocks } from "../src/browser/profile-locks.js";

const temporaryDirectories: string[] = [];
afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("clearStaleChromiumLocks", () => {
  it("removes only Chromium singleton files", () => {
    const directory = mkdtempSync(join(tmpdir(), "kinorium-profile-"));
    temporaryDirectories.push(directory);
    for (const name of ["SingletonCookie", "SingletonLock", "SingletonSocket"]) {
      symlinkSync("stale-target", join(directory, name));
    }
    writeFileSync(join(directory, "Cookies"), "preserve");

    clearStaleChromiumLocks(directory);

    expect(existsSync(join(directory, "SingletonLock"))).toBe(false);
    expect(existsSync(join(directory, "Cookies"))).toBe(true);
  });
});
