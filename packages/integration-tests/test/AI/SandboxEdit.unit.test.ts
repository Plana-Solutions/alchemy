import { Edit } from "@alchemy.run/ai/CodingTools";
import { Sandbox, Sandboxes } from "@alchemy.run/ai/Sandbox";
import { Edit as SandboxEdit } from "@alchemy.run/ai/SandboxCodingTools";
import { ThreadStateStore } from "@alchemy.run/ai/ThreadState";
import { callTool, ToolCall } from "@alchemy.run/ai/Tool";
import { describe, expect, test } from "@alchemy.run/test";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";

describe("Sandbox edit", { tags: ["unit"] }, () => {
  test.effect("counts nonoverlapping matches and writes only a unique nonempty match", () =>
    Effect.gen(function* () {
      const edit = yield* Edit;
      if (edit.kind !== "tool") return yield* Effect.die("Expected the sandbox tool");
      const writes: Array<[string, string | Uint8Array]> = [];
      const call = (text: string, oldText: string) =>
        callTool(edit.spec, edit.handler, { path: "data", oldText, newText: "$&🙂" }).pipe(
          Effect.provideService(Sandbox, {
            exec: () => Effect.die("unused"),
            readFile: () => Effect.die("unused"),
            readTextFile: () => Effect.succeed(text),
            writeFile: (path, content) =>
              Effect.sync(() => {
                writes.push([path, content]);
              }),
          }),
        );

      const csv = Array.from({ length: 1_500 }, (_, i) => "," + i).join("");
      for (const [text, oldText, count] of [
        ["abc", "x", 0],
        ["aaaaa", "aa", 2],
        [csv, ",", 1_500],
        [csv + ",", ",", 1_501],
        ["id,price,value\n" + "1,3,44,55\n".repeat(1_000) + "end,", ",", 3_003],
        [",".repeat(8_191) + "x,,", ",", 8_193],
        [(",".repeat(2_047) + "x").repeat(3), ",", 6_141],
        [["x", "y", "z"].map((gap) => ",".repeat(2_047) + gap).join(""), ",", 6_141],
        ["界".repeat(3_001) + "🙂" + "界".repeat(3_033), "界", 6_034],
        ["a".repeat(5_001) + "x" + "a".repeat(129), "aa", 2_564],
        ["ab".repeat(33) + "x" + "ab".repeat(31) + "y".repeat(5_000) + "ab", "ab", 65],
        [[32, 8, 7, 2_600].map((n) => "ab".repeat(n)).join("!"), "ab", 2_647],
        [[36, 37, 63, 12, 13, 2_600].map((n) => "ab".repeat(n)).join("!"), "ab", 2_761],
        [Array.from({ length: 960 }, (_, i) => ",".repeat(8 + (i % 24)) + i).join(""), ",", 18_720],
        [Array.from({ length: 128 }, (_, i) => ",".repeat(32 + (i % 32)) + i).join(""), ",", 6_080],
        ["🙂".repeat(4_096), "\ude42", 4_096],
        ["🙂".repeat(10_000), "🙂", 10_000],
        ["", "", -1],
        ["a", "", 0],
        ["🙂", "", 1],
      ] as const) {
        const result = yield* call(text, oldText);
        expect(result.isError).toEqual(true);
        expect(result.text).toEqual(
          count === 0
            ? "oldText was not found in data"
            : `oldText matches ${count} places in data: add surrounding lines so it matches one`,
        );
      }
      expect(writes).toEqual([]);

      const result = yield* call("baaa", "aa");
      expect(result.structured).toEqual({ bytes: 8 });
      expect(writes).toEqual([["data", "b$&🙂a"]]);

      const suffix = "a".repeat(8_192);
      const unique = yield* call("," + suffix, ",");
      expect(unique.structured).toEqual({ bytes: 8_198 });
      expect(writes[1]).toEqual(["data", "$&🙂" + suffix]);
    }).pipe(
      Effect.provide(SandboxEdit),
      Effect.provideService(Sandboxes, {
        open: () => Effect.die("unused"),
        suspend: () => Effect.void,
        remove: () => Effect.void,
      }),
      Effect.provideService(ToolCall, { conversationId: "test", callId: "edit" }),
      Effect.provideService(ThreadStateStore, {
        get: () => Effect.succeed(undefined),
        put: () => Effect.void,
        swap: () => Effect.succeed(false),
      }),
      Effect.provide(RuntimeContext.phantom),
    ),
  );
});
