import { unlinkSync } from "node:fs";
import { join } from "node:path";

export function clearStaleChromiumLocks(profileDir: string): void {
  for (const name of ["SingletonCookie", "SingletonLock", "SingletonSocket"]) {
    try {
      unlinkSync(join(profileDir, name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}
