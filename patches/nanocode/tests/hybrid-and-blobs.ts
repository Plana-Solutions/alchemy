import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { crc32, deflateSync } from "node:zlib";
import { AgentRuntime } from "../dist/index.js";
import * as HostCells from "../dist/HostCells.js";
import * as SessionOptions from "../dist/cloudflare/internal/SessionOptions.js";
import { open } from "../dist/node/Sql.js";

function png(size: number) {
  function word(value: number) {
    const out = Buffer.alloc(4);
    out.writeUInt32BE(value);
    return out;
  }
  function chunk(name: string, data: Buffer) {
    const payload = Buffer.concat([Buffer.from(name), data]);
    return Buffer.concat([word(data.length), payload, word(crc32(payload))]);
  }
  const rows = Buffer.alloc((3 * size + 1) * size);
  for (let at = 0, seed = 1; at < rows.length; at++)
    if (at % (3 * size + 1)) rows[at] = (seed = (seed * 48271) % 2147483647) & 31;
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", Buffer.concat([word(size), word(size), Buffer.from([8, 2, 0, 0, 0])])),
    chunk("IDAT", deflateSync(rows, { level: 0 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function sse(events: unknown[]) {
  return new Response(
    events.map((e) => "event: " + (e as { type: string }).type + "\ndata: " + JSON.stringify(e) + "\n\n").join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

function toolTurn(step: number, call: { id: string; name: string; input: unknown } | null) {
  return sse([
    {
      type: "message_start",
      message: {
        id: "m" + step,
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
        ? { type: "tool_use", id: call.id, name: call.name, input: {} }
        : { type: "text", text: "" },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: call
        ? { type: "input_json_delta", partial_json: JSON.stringify(call.input) }
        : { type: "text_delta", text: "done" },
    },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: call ? "tool_use" : "end_turn", stop_sequence: null },
      usage: { output_tokens: 4 },
    },
    { type: "message_stop" },
  ]);
}

test("defaultOrchestration and directCodeTools flow into SessionOptions", () => {
  const descriptor = {
    account_id: "acct",
    session_id: "sid",
    session_name: "s",
    subscription: false,
  };

  const cfg = SessionOptions.config(descriptor, {
    app: {
      authenticate: () => "acct",
      defaultOrchestration: { claude: "direct", codex: "direct" },
      directCodeTools: ["html_preview", "html_render"],
      egress: () => ({ fetch: () => Promise.resolve(new Response()) }),
    },
    attached: [],
    both: false,
    child: undefined,
    codexEndpoint: "https://api.openai.com/v1",
    date: () => "2026-12-26",
    enabled: false,
    env: {} as never,
    hands: false,
    limits: undefined,
    mcpServers: [],
    model: "claude-opus-4-7",
    other: "codex",
    otherLimits: undefined,
    provider: "claude",
    scope: "s",
    sessionId: "sid",
    shell: undefined,
  });
  assert.equal(cfg.claude_orchestration, "direct");
  assert.equal(cfg.codex_orchestration, "direct");
  assert.deepEqual(cfg.direct_code_tools, ["html_preview", "html_render"]);
});

test("hybrid native Code Mode exposes direct_code_tools alongside exec+wait and blobs structured_result images", async () => {
  const module = await WebAssembly.compile(
    readFileSync(new URL("../dist/nanocode_wasm_front.wasm", import.meta.url)),
  );
  const sql = open(":memory:");
  const blobs = new Map<string, Uint8Array>();
  const publishedEvents: unknown[] = [];
  const runtime = await AgentRuntime.instantiate(module, sql, {
    blobs: {
      threshold: 1024,
      put(key, bytes) {
        blobs.set(key, bytes);
      },
      get(key) {
        return blobs.get(key) ?? null;
      },
    },
    published(events) {
      publishedEvents.push(...events);
    },
  });
  const samplePng = png(128);
  const sampleBase64 = samplePng.toString("base64");
  assert.ok(sampleBase64.length > 20_000, "test PNG should exceed blob threshold");

  let step = 0;
  let advertisedTools: string[] = [];
  let previewCalls = 0;
  let catalogCalls = 0;
  let secondTurnToolResults: unknown[] = [];
  let thirdTurnToolResults: unknown[] = [];
  let fourthTurnToolResults: unknown[] = [];

  try {
    await runtime.open(
      {
        scope: "s",
        session_id: "01a22500-0000-7000-8000-000000000002",
        provider: "claude",
        model: "claude-opus-5-5",
        endpoint: "https://api.anthropic.com/v1/messages",
        subscription: false,
        claude_orchestration: "code_mode",
        host_cells: true,
        direct_code_tools: ["preview_tool"],
        hands: false,
        tools: [
          {
            name: "preview_tool",
            description: "Render preview image",
            parameters: { type: "object", properties: {} },
            content: true,
          },
          {
            name: "catalog_tool",
            description: "Code-mode-only catalog tool",
            parameters: { type: "object", properties: {} },
          },
        ],
      },
      {
        cells: HostCells.create(),
        tools: {
          call: async (name) => {
            if (name === "preview_tool") {
              previewCalls += 1;
              return {
                content: [
                  { type: "input_text", text: JSON.stringify({ ok: true, width: 128 }) },
                  {
                    type: "input_image",
                    image_url: `data:image/png;base64,${sampleBase64}`,
                    detail: "auto",
                  },
                ],
                structured_result: {
                  ok: true,
                  width: 128,
                  preview: { type: "image", mimeType: "image/png", data: sampleBase64 },
                },
              };
            }
            if (name === "catalog_tool") {
              catalogCalls += 1;
              return { ok: true, count: 42 };
            }
            throw new Error(`unexpected tool ${name}`);
          },
        },
        dispatch: async ({ body }) => {
          const parsed = (await new Response(body).json()) as {
            tools?: { name: string }[];
            messages: { role: string; content: unknown[] }[];
          };
          if (step === 0) {
            advertisedTools = (parsed.tools ?? []).map((t) => t.name);
            step += 1;
            return toolTurn(0, { id: "c1", name: "preview_tool", input: {} });
          }
          if (step === 1) {
            secondTurnToolResults = parsed.messages
              .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
              .filter((b: any) => b?.type === "tool_result");
            step += 1;
            // Attempt direct call to code-mode-only tool: must be refused without executing handler.
            return toolTurn(1, { id: "c2", name: "catalog_tool", input: {} });
          }
          if (step === 2) {
            thirdTurnToolResults = parsed.messages
              .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
              .filter((b: any) => b?.type === "tool_result");
            step += 1;
            // Invoke both catalog_tool and preview_tool inside a native exec cell to verify
            // code-mode-only dispatch and nested structured_result image blobbing.
            return toolTurn(2, {
              id: "c3",
              name: "exec",
              input: {
                code: "const cat = await tools.catalog_tool({}); const p = await tools.preview_tool({}); text(JSON.stringify({ cat, width: p.structuredContent.width }));",
              },
            });
          }
          fourthTurnToolResults = parsed.messages
            .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
            .filter((b: any) => b?.type === "tool_result");
          step += 1;
          return toolTurn(3, null);
        },
      },
    );

    await runtime.submit("s", { request_id: "turn", prompt: "test hybrid", metadata: {} });
    while ((await runtime.pending("s")).length) await runtime.drive("turn");
    assert.equal((await runtime.turn("s", "turn"))?.report.status, "completed");

    // 1. Direct + Code Mode hybrid advertisement
    assert.ok(advertisedTools.includes("exec"), `expected exec in ${advertisedTools}`);
    assert.ok(advertisedTools.includes("wait"), `expected wait in ${advertisedTools}`);
    assert.ok(
      advertisedTools.includes("preview_tool"),
      `expected preview_tool directly in ${advertisedTools}`,
    );
    assert.ok(
      !advertisedTools.includes("catalog_tool"),
      `did not expect catalog_tool directly in ${advertisedTools}`,
    );

    // 2. Direct preview_tool executed (plus 1 nested call inside exec) and delivered multimodal image to Claude
    assert.equal(previewCalls, 2);
    const c1Result = secondTurnToolResults.find((r: any) => r.tool_use_id === "c1") as any;
    assert.ok(c1Result, "missing c1 tool_result");
    assert.ok(
      Array.isArray(c1Result.content) && c1Result.content.some((b: any) => b.type === "image"),
      `expected multimodal image block in direct tool_result, got: ${JSON.stringify(c1Result).slice(0, 500)}`,
    );

    // 3. Non-direct catalog_tool refused direct invocation, then succeeded inside exec
    assert.equal(catalogCalls, 1);
    const c2Result = thirdTurnToolResults.find((r: any) => r.tool_use_id === "c2") as any;
    assert.ok(c2Result?.is_error, "expected catalog_tool direct call to error");
    assert.match(String(c2Result.content), /no such tool|code mode|unknown|unavailable|not available/i);
    const c3Result = fourthTurnToolResults.find((r: any) => r.tool_use_id === "c3") as any;
    assert.ok(c3Result && !c3Result.is_error, "expected exec cell c3 to succeed");
    assert.match(JSON.stringify(c3Result.content), /42/);
    assert.match(JSON.stringify(c3Result.content), /128/);

    // 4. Blob externalization kept durable SQLite mws_gate rows tiny AND decoded events free of raw PNG base64
    assert.ok(blobs.size >= 1, "expected image to be stored in blob store");
    const gateRows = sql.transaction("check", "gates", [
      ["SELECT length(body) FROM mws_gate"],
    ])[0] as [number][];
    assert.ok(gateRows.length > 0, "expected durable gate rows");
    const maxGateBytes = Math.max(...gateRows.map(([len]) => len));
    assert.ok(
      maxGateBytes < 16_000,
      `expected durable mws_gate rows to be tiny after blob externalization, got ${maxGateBytes} bytes`,
    );
    const decodedText = JSON.stringify(publishedEvents);
    assert.ok(publishedEvents.length > 0, "expected published durable events");
    assert.ok(
      !decodedText.includes(sampleBase64.slice(0, 128)),
      "raw PNG base64 leaked into published durable events",
    );
    assert.ok(
      decodedText.includes("nanocode-blob:image/png;"),
      "expected nanocode-blob URL in published durable events",
    );
  } finally {
    await runtime.dispose();
    sql.close();
  }
});
