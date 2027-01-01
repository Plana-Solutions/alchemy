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
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Case = {
  orchestration: "direct" | "code_mode";
  /** Who runs `sleep 60`. */
  agent: "root" | "subagent";
  background: boolean;
};
const spawn = {
  role: "helper",
  task: "CHILD_TASK",
  harness: null,
  model: null,
  thinking: null,
  reasoning_mode: null,
  output_contract: null,
};
const cases = (["direct", "code_mode"] as const).flatMap((orchestration) =>
  (["root", "subagent"] as const).map((agent) => ({ orchestration, agent })),
);

/**
 * Start `sleep 60`, run `after` once the workspace has it, then close the session. Return whether
 * the command was still running before that, and why its signal aborted.
 */
async function aborted(
  { orchestration, agent, background }: Case,
  /** `finish` lets the model end its turn. Until then the turn waits for the model. */
  after: (runtime: Runtime, finish: () => Promise<void>) => Promise<unknown>,
) {
  const module = await WebAssembly.compile(
    readFileSync(new URL("../dist/nanocode_wasm_front.wasm", import.meta.url)),
  );
  const sql = open(":memory:");
  const runtime = await AgentRuntime.instantiate(module, sql, { published() {} });
  const started = Promise.withResolvers<AbortSignal>();
  const finishing = Promise.withResolvers<void>();
  const call = (name: string, input: unknown) =>
    orchestration === "direct"
      ? { name, input }
      : { name: "exec", input: { code: `await tools.${name}(${JSON.stringify(input)})` } };
  const bash = call("Bash", { command: "sleep 60", run_in_background: background });
  const answered = new Set<string>();
  let replies = 0;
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
      dispatch: async ({ body }) => {
        const { messages } = await new Response(body).json();
        const asker = JSON.stringify(messages[0]).includes("CHILD_TASK") ? "subagent" : "root";
        const id = "m" + ++replies;
        if (!answered.has(asker)) {
          answered.add(asker);
          if (asker === agent) return reply(id, bash);
          return reply(id, call("spawn_agent", spawn));
        }
        await finishing.promise;
        return reply(id);
      },
    },
  );
  await runtime.submit("s", { request_id: "turn", prompt: "go", metadata: {} });
  const turn = (async () => {
    while ((await runtime.pending("s")).length) await runtime.drive("turn");
  })().catch(() => {});
  try {
    const signal = await started.promise;
    await wait(50);
    await after(runtime, async () => {
      finishing.resolve();
      await turn;
    });
    const outlived = !signal.aborted;
    await runtime.dispose();
    assert.equal(signal.aborted, true);
    return { outlived, reason: (signal.reason as Error).name };
  } finally {
    finishing.resolve();
    await runtime.dispose();
    await turn;
    sql.close();
  }
}

const stopped = { outlived: false, reason: "AbortError" };
const closed = { outlived: true, reason: "SessionClosed" };

for (const { orchestration, agent } of cases) {
  const who = `${agent}, ${orchestration}`;

  for (const background of [false, true])
    test(`a stopped turn stops its ${background ? "background" : "foreground"} command: ${who}`, { timeout: 20_000 }, async () => {
      const stop = (runtime: Runtime) => runtime.cancel("s", "turn", {});
      assert.deepEqual(await aborted({ orchestration, agent, background }, stop), stopped);
    });

  test(`a background command outlives a turn that finished, and a later Stop: ${who}`, { timeout: 20_000 }, async () => {
    const later = async (runtime: Runtime, finish: () => Promise<void>) => {
      await finish();
      await runtime.submit("s", { request_id: "later", prompt: "go on", metadata: {} });
      const drive = runtime.drive("later").catch(() => {});
      await runtime.cancel("s", "later", {});
      await drive;
    };
    assert.deepEqual(await aborted({ orchestration, agent, background: true }, later), closed);
  });

  test(`a session that closes during a foreground command stops it: ${who}`, { timeout: 20_000 }, async () => {
    const { reason } = await aborted({ orchestration, agent, background: false }, async () => {});
    assert.equal(reason, "AbortError");
  });
}

test("Claude foreground Bash keeps the complete output behind a short preview", async () => {
  const wasm = readFileSync(new URL("../dist/nanocode_wasm_claude.wasm", import.meta.url));
  const sql = open(":memory:");
  const runtime = await AgentRuntime.instantiate(await WebAssembly.compile(wasm), sql, {
    published() {},
  });
  const files = new Map<string, string>();
  const stdout = "Göteborg 🏠\n".repeat(4_000);
  let result = "";
  let calls = 0;
  try {
    await runtime.open(
      {
        workspace: "/workspace",
        scope: "s",
        session_id: "01a22500-0000-7000-8000-000000000003",
        provider: "claude",
        model: "claude-opus-5-5",
        endpoint: "https://api.anthropic.com/v1/messages",
        subscription: false,
        claude_orchestration: "direct",
        hands: false,
        tools: [],
      },
      {
        workspace: {
          read: async (path) => files.get(path) ?? null,
          write: async (path, text) => { files.set(path, text); },
          remove: async (path) => { files.delete(path); },
          run: async () => ({ stdout, stderr: "", exit_code: 0, truncated: false }),
        },
        dispatch: async ({ body }) => {
          if (++calls === 1) return reply("m1", { name: "Bash", input: { command: "cat plan" } });
          const { messages } = await new Response(body).json();
          const block = messages.at(-1).content.find((b: { type: string }) => b.type === "tool_result");
          result = typeof block.content === "string" ? block.content : block.content[0].text;
          return reply("m2");
        },
      },
    );
    await runtime.submit("s", { request_id: "turn", prompt: "go", metadata: {} });
    while ((await runtime.pending("s")).length) await runtime.drive("turn");
    assert.equal(calls, 2);
    assert.match(result, /Göteborg 🏠/);
    assert.ok(result.length < 2500);
    const path = result.match(/Full output saved to: ([^\n]+)/)?.[1];
    assert.ok(path && path.startsWith("/workspace/"));
    assert.equal(files.get(path), stdout);
  } finally {
    await runtime.dispose();
    sql.close();
  }
});
