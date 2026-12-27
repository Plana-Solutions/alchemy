import { Read } from "@alchemy.run/ai/CodingTools";
import { Sandbox, Sandboxes } from "@alchemy.run/ai/Sandbox";
import { Read as SandboxRead } from "@alchemy.run/ai/SandboxCodingTools";
import { ThreadStateStore } from "@alchemy.run/ai/ThreadState";
import { callTool, ToolCall } from "@alchemy.run/ai/Tool";
import { describe, expect, test } from "@alchemy.run/test";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";

describe("Sandbox read", { tags: ["unit"] }, () => {
  test.effect("numbers the selected lines and keeps the exact UTF-16 tail and file count", () =>
    Effect.gen(function* () {
      const read = yield* Read;
      if (read.kind !== "tool") return yield* Effect.die("Expected the sandbox tool");
      const call = (text: string, offset?: number, limit?: number) =>
        callTool(read.spec, read.handler, { path: "data", offset, limit }).pipe(
          Effect.provideService(Sandbox, {
            exec: () => Effect.die("unused"),
            readFile: () => Effect.die("unused"),
            writeFile: () => Effect.die("unused"),
            readTextFile: () => Effect.succeed(text),
          }),
        );

      for (const [text, offset, limit] of [
        [""],
        ["a\r\n\n🙂\n", 2, 3],
        ["a\nb", 3, 1],
        ["a\nb", 1, 0],
        ["a\nb\nc\n", -1, -1],
        ["a\nb\nc", 1.5, 1.5],
        ["a\nb", NaN, 1],
        ["a\nb", 1, NaN],
        ["x".repeat(29_998)],
        ["🙂" + "x".repeat(29_999)],
        ["line\r\n".repeat(20_000), 99, 10_000],
        ["\n".repeat(30_001), 1, 40_000],
        ["file contents\n".repeat(10_000)],
      ] as const) {
        const all = text.split("\n");
        const first = Math.max(1, offset ?? 1);
        const page = all
          .slice(first - 1, first - 1 + (limit ?? 2000))
          .map((line, i) => `${first + i}\t${line}`)
          .join("\n");
        const result = yield* call(text, offset, limit);
        expect(result.structured).toEqual({
          lines: all.length,
          content:
            page.length <= 30_000
              ? page
              : `[${page.length - 30_000} characters cut]\n${page.slice(-30_000)}`,
        });
      }
    }).pipe(
      Effect.provide(SandboxRead),
      Effect.provideService(Sandboxes, {
        open: () => Effect.die("unused"),
        suspend: () => Effect.void,
        remove: () => Effect.void,
      }),
      Effect.provideService(ToolCall, { conversationId: "test", callId: "read" }),
      Effect.provideService(ThreadStateStore, {
        get: () => Effect.succeed(undefined),
        put: () => Effect.void,
        swap: () => Effect.succeed(false),
      }),
      Effect.provide(RuntimeContext.phantom),
    ),
  );
});
