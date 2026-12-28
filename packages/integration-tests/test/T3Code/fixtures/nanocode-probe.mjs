// Test-only ACP transport for the pinned Nanocode SDK's Notes process.
import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createInterface } from "node:readline";
import * as AI from "@alchemy.run/ai";
import { HarnessLive } from "@alchemy.run/nanocode";
import { SqliteStorage } from "@alchemy.run/nanocode/Bun";
import * as BunServices from "@effect/platform-bun/BunServices";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Assistant, Qwen, qwenLive, recover } from "./nanocode-checks.mjs";
import { Notes, Canned, cannedLive } from "./test/Nanocode/fixtures/Notes.ts";

const modelRoot = process.argv[3];
const modelId = modelRoot ? "qwen" : "canned";
const models = {
  currentModelId: modelId,
  availableModels: [{ modelId, name: modelId }],
};
const send = (packet) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...packet }) + "\n");
async function answer(sessionId, prompt) {
  const db = join(process.argv[2], sessionId + ".sqlite");
  // Drop the first reply, close the harness, then replay its request
  // against the same SQLite file before answering T3.
  const requestId = randomUUID();
  let calls = 0;
  const onCall = Effect.sync(() => {
    calls++;
  });
  const model = modelRoot ? qwenLive(modelRoot, onCall) : cannedLive(onCall);
  const live = Layer.mergeAll(
    HarnessLive,
    AI.DefaultModel(modelRoot ? Qwen : Canned),
    RuntimeContext.phantom,
  ).pipe(Layer.provideMerge(Layer.mergeAll(model, SqliteStorage(db))));
  const run = () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const session = (yield* modelRoot ? Assistant : Notes).get(sessionId);
        const reply = yield* session.prompt(prompt.map((p) => p.text).join("\n"), {
          requestId,
        });
        return { text: reply.text, count: (yield* session.history()).items.length };
      }).pipe(Effect.provide(live), Effect.provide(BunServices.layer)),
    );
  const original = await run();
  assert.equal(calls, 1);
  const reply = await run();
  assert.deepEqual(reply, original);
  assert.equal(calls, 1);
  return reply;
}
const sessions = new Set();
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  try {
    if (method === "initialize") {
      send({
        id,
        result: {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true, promptCapabilities: {} },
          authMethods: [],
          agentInfo: { name: "Nanocode probe", version: "1" },
        },
      });
    } else if (method === "session/new") {
      const sessionId = randomUUID();
      sessions.add(sessionId);
      send({ id, result: { sessionId, models } });
    } else if (method === "session/load" && /^[a-f0-9-]{36}$/.test(params.sessionId)) {
      sessions.add(params.sessionId);
      send({ id, result: { models } });
    } else if (method === "session/prompt" && sessions.has(params.sessionId)) {
      const { sessionId, prompt } = params;
      const message = prompt.map((p) => p.text).join("\n");
      // T3 can wrap a follow-up with context when it switches model.
      const reply = message.includes("[probe:interrupt-write]")
        ? { text: recover(process.argv[2], sessionId) }
        : await answer(sessionId, prompt);
      send({
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: reply.text },
          },
        },
      });
      send({ id, result: { stopReason: "end_turn" } });
    } else send({ id, error: { code: -32601, message: "Unsupported probe method" } });
  } catch (error) {
    console.error(error);
    send({ id, error: { code: -32603, message: "Nanocode probe failed" } });
  }
}
