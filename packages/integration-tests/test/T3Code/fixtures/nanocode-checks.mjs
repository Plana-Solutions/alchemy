import { strict as assert } from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import * as AI from "@alchemy.run/ai";
import { LanguageModel, Response } from "effect/ai";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

export class Qwen extends AI.Model()("qwen") {}
export class Assistant extends (AI.Process()("Assistant", {
  description: "Answer short questions.",
})`Answer the user's question concisely.`) {}

export const qwenLive = (root, onCall) =>
  Qwen.layer(
    Layer.effect(
      LanguageModel.LanguageModel,
      LanguageModel.make({
        generateText: () => Effect.die("Expected streaming"),
        streamText: ({ prompt }) =>
          Stream.unwrap(
            Effect.gen(function* () {
              const message = prompt.content.findLast((m) => m.role === "user");
              const text = message.content
                .filter((part) => part.type === "text")
                .map((part) => part.text)
                .join("\n");
              const input = /<user_request>\n([\s\S]*)\n<\/user_request>/.exec(text)?.[1] ?? text;
              yield* onCall;
              const delta = yield* Effect.try(() =>
                execFileSync("node", [join(import.meta.dir, "qwen.mjs"), root], {
                  input,
                  encoding: "utf8",
                  timeout: 45000,
                }),
              );
              const usage = Response.Usage.make({
                inputTokens: {
                  total: undefined,
                  uncached: undefined,
                  cacheRead: undefined,
                  cacheWrite: undefined,
                },
                outputTokens: { total: undefined, text: undefined, reasoning: undefined },
              });
              return Stream.make(
                { type: "text-start", id: "answer" },
                { type: "text-delta", id: "answer", delta },
                { type: "text-end", id: "answer" },
                { type: "finish", reason: "stop", usage },
              );
            }),
          ),
      }),
    ),
  );

// The public Nanocode crash fixture exits after recording a simulated external
// write. A fresh process must recover the receipt without entering the tool.
export function recover(directory, sessionId) {
  const db = join(directory, sessionId + ".crash.sqlite");
  const run = () =>
    spawnSync(process.execPath, [join(directory, "Crash.ts"), db, "receipt", sessionId], {
      encoding: "utf8",
      timeout: 12000,
    });
  const first = run();
  assert.equal(first.status, 23);
  assert.equal(first.stdout.trim(), "charge toolu_once");
  const second = run();
  assert.equal(second.status, 0);
  const receipt = "receipt-" + sessionId + " toolu_once";
  assert.equal(second.stdout.trim(), "recover charge toolu_once\nreply " + receipt);
  assert.equal(readFileSync(db + ".attempts", "utf8"), "toolu_once\n");
  assert.equal(
    readdirSync(directory).filter(
      (name) => name.startsWith(sessionId + ".crash.sqlite.") && name.endsWith(".toolu_once"),
    ).length,
    1,
  );
  return receipt;
}
