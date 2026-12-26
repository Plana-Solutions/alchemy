import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";

test.skipIf(process.platform !== "darwin" || !process.env.BT_BIN)(
  "a login agent respects ownership and forgets its capture window on destroy",
  async () => {
    // launchd runs jobs for the logged-in user. Isolate both its label and all files.
    const home = await mkdtemp("/tmp/alchemy-bt-test-");
    try {
      const child = Bun.spawn([process.execPath, join(import.meta.dir, "fixtures/watcher.ts")], {
        env: { HOME: home, PATH: process.env.PATH, BT_BIN: process.env.BT_BIN },
        stderr: "inherit",
      });
      expect(await child.exited).toBe(0);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
  90000,
);
