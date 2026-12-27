import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as HostCells from "../dist/HostCells.js";
import { AgentRuntime } from "../dist/index.js";
import { open } from "../dist/node/Sql.js";

function reply(id: string, call?: { name: string; input: unknown }) {
  const events = [
    {
      type: "message_start",
      message: {
        id,
        type: "message",
        role: "assistant",
        model: "claude-opus-5-5",
        content: [],
        usage: { input_tokens: 8, output_tokens: 0 },
      },
    },
    {
      type: "content_block_start",
      index: 0,
      content_block: call
        ? { type: "tool_use", id: "call", name: call.name, input: {} }
        : { type: "text", text: "" },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: call
        ? { type: "input_json_delta", partial_json: JSON.stringify(call.input) }
        : { type: "text_delta", text: "ok" },
    },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: call ? "tool_use" : "end_turn", stop_sequence: null },
      usage: { output_tokens: 1 },
    },
    { type: "message_stop" },
  ];
  return new Response(
    events.map((e) => "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n").join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

type Runtime = Awaited<ReturnType<typeof AgentRuntime.instantiate>>;
const orchestrations = ["direct", "code_mode"] as const;

/** Start `sleep 60`, run `after` once the workspace has it, and return why its signal aborted. */
async function aborted(
  orchestration: (typeof orchestrations)[number],
  background: boolean,
  after: (runtime: Runtime) => Promise<unknown>,
) {
  const module = await WebAssembly.compile(
    readFileSync(new URL("../dist/nanocode_wasm_front.wasm", import.meta.url)),
  );
  const sql = open(":memory:");
  const runtime = await AgentRuntime.instantiate(module, sql, { published() {} });
  const started = Promise.withResolvers<AbortSignal>();
  const input = { command: "sleep 60", run_in_background: background };
  let calls = 0;
  await runtime.open(
    {
      workspace: "/workspace",
      scope: "s",
      session_id: "01a22500-0000-7000-8000-000000000003",
      provider: "claude",
      model: "claude-opus-5-5",
      endpoint: "https://api.anthropic.com/v1/messages",
      subscription: false,
      claude_orchestration: orchestration,
      host_cells: true,
      hands: false,
      tools: [],
    },
    {
      cells: HostCells.create(),
      workspace: {
        read: async () => null,
        write: async () => {},
        remove: async () => {},
        run: (_, signal) => {
          started.resolve(signal);
          return new Promise((_, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason)),
          );
        },
      },
      dispatch: async () =>
        calls++
          ? reply("m" + calls)
          : reply(
              "m1",
              orchestration === "direct"
                ? { name: "Bash", input }
                : { name: "exec", input: { code: `await tools.Bash(${JSON.stringify(input)})` } },
            ),
    },
  );
  await runtime.submit("s", { request_id: "turn", prompt: "go", metadata: {} });
  const turn = (async () => {
    while ((await runtime.pending("s")).length) await runtime.drive("turn");
  })().catch(() => {});
  try {
    const signal = await started.promise;
    await after(runtime);
    if (background) await turn;
    const outlived = !signal.aborted;
    await runtime.dispose();
    assert.equal(signal.aborted, true);
    return { outlived, reason: (signal.reason as Error).name };
  } finally {
    await runtime.dispose();
    await turn;
    sql.close();
  }
}

const stop = (runtime: Runtime) => runtime.cancel("s", "turn", {});
const nothing = async () => {};

for (const orchestration of orchestrations) {
  test("nobody stopped a background command whose session closed: " + orchestration, async () => {
    const closed = { outlived: true, reason: "SessionClosed" };
    assert.deepEqual(await aborted(orchestration, true, nothing), closed);
  });

  test("a stopped turn stops its command: " + orchestration, async () => {
    assert.equal((await aborted(orchestration, false, stop)).reason, "AbortError");
  });

  test("a session that closes during a command stops it: " + orchestration, async () => {
    assert.equal((await aborted(orchestration, false, nothing)).reason, "AbortError");
  });
}
