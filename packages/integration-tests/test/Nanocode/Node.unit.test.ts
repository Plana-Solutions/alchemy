import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, test } from "@alchemy.run/test";
import * as Effect from "effect/Effect";

describe("Nanocode Node SQLite", { tags: ["unit", "provider:nanocode"] }, () => {
  test.effect("reentrant opens share the module load and release cancelled waiters", () =>
    Effect.promise(async () => {
      const script = fileURLToPath(new URL("./fixtures/NodeSqlite.ts", import.meta.url));
      await promisify(execFile)("node", ["--expose-gc", script], { timeout: 10000 });
    }),
  );
});
