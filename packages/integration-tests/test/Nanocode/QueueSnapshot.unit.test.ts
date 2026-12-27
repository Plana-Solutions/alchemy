import { test, expect, describe } from "@alchemy.run/test";
import * as Effect from "effect/Effect";
import { queueSnapshot } from "../../../nanocode/src/internal/queue.ts";

describe("Nanocode queue snapshots", { tags: ["unit", "provider:nanocode"] }, () => {
  test.effect("a failed queue read stays dirty until the SDK snapshot is published", () =>
    Effect.gen(function* () {
      let reads = 0;
      let published = 0;
      const snapshot = queueSnapshot("queue", () => published++);
      const runtime = {
        pending: async () => {
          if (++reads <= 2) throw new Error("pending unavailable");
          return [];
        },
      };
      snapshot.dirty = true;
      expect((yield* Effect.flip(snapshot.flush(runtime))).message).toContain(
        "pending unavailable",
      );
      expect((yield* Effect.flip(snapshot.refresh(runtime))).message).toContain(
        "pending unavailable",
      );
      expect(published).toBe(0);
      yield* snapshot.flush(runtime);
      yield* snapshot.flush(runtime);
      expect(reads).toBe(3);
      expect(published).toBe(1);
    }),
  );
});
