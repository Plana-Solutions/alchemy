import * as AI from "@alchemy.run/ai";
import { resolveHostTools } from "@alchemy.run/ai/internal/HostTools";
import { callTool, mcpToolResult, toolOutput } from "@alchemy.run/ai/Tool";
import { complete as openCodeComplete } from "@alchemy.run/opencode/internal/chat";
import { promptOf } from "@alchemy.run/pi/internal/provider";
import { mcpRegistrations } from "@alchemy.run/pi/internal/mcp";
import { toRegistration } from "@alchemy.run/pi/Tool";
import { describe, expect, test } from "@alchemy.run/test";
import { RuntimeContext } from "alchemy/RuntimeContext";
import { base64ToBytes } from "alchemy/Util/base64";
import { LanguageModel, McpClient, McpSchema, Response, type Prompt } from "effect/ai";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

const PIXEL_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8s0AAAAASUVORK5CYII=";
const PDF_B64 = "JVBERi0xLjQK";

const PreviewSchema = Schema.Struct({
  width: Schema.Int,
  height: Schema.Int,
  screenshot: Schema.Struct({
    mimeType: Schema.Literal("image/png"),
    width: Schema.Int,
    height: Schema.Int,
  }),
});

const PreviewTool = AI.Tool(
  "preview",
  {
    description: "Render a preview image.",
    parameters: Schema.Struct({ label: Schema.String }),
    success: PreviewSchema,
    content: true,
  },
  ({ label }) =>
    Effect.succeed(
      toolOutput(
        {
          width: 728,
          height: 1200,
          screenshot: { mimeType: "image/png" as const, width: 728, height: 1200 },
        },
        [
          { type: "text", text: `Preview for ${label}` },
          { type: "image", mediaType: "image/png", data: base64ToBytes(PIXEL_B64) },
          { type: "file", mediaType: "application/pdf", data: PDF_B64, fileName: "plan.pdf" },
        ],
      ),
    ),
);

class FakeMcp extends AI.McpServer<FakeMcp>()("fake") {}

const fakeMcpClient = Layer.succeed(McpClient.McpClient, {
  listTools: () =>
    Effect.succeed([
      new McpSchema.Tool({
        name: "snapshot",
        description: "Capture snapshot",
        inputSchema: { type: "object", properties: {} },
      }),
    ]),
  callTool: () =>
    Effect.succeed(
      new McpSchema.CallToolResult({
        isError: false,
        structuredContent: { width: 640, height: 480 },
        content: [
          { type: "text", text: "captured" },
          { type: "image", mimeType: "image/png", data: base64ToBytes(PIXEL_B64) },
          {
            type: "resource",
            resource: {
              uri: "file:///tmp/doc.pdf",
              mimeType: "application/pdf",
              blob: base64ToBytes(PDF_B64),
            },
          },
        ],
      }),
    ),
} as unknown as McpClient.McpClient["Service"]);

const fakeServices = () =>
  Context.make(AI.ToolCall, { conversationId: "conv-1", callId: "call-1" }).pipe(
    Context.add(AI.Sandbox, {
      exec: () => Effect.die("unused"),
      readFile: () => Effect.die("unused"),
      readTextFile: () => Effect.die("unused"),
      writeFile: () => Effect.die("unused"),
    }),
    Context.add(AI.ThreadStateStore, {
      get: () => Effect.succeed(undefined),
      put: () => Effect.void,
      swap: () => Effect.succeed(false),
    }),
  );

describe("Multimodal AI.Tool and MCP adapters", { tags: ["unit"] }, () => {
  test.effect("callTool preserves content blocks and keeps structured base64-free", () =>
    Effect.gen(function* () {
      const result = yield* callTool(PreviewTool.spec, PreviewTool.handler, {
        label: "site-plan",
      }).pipe(Effect.provideContext(fakeServices()), Effect.provide(RuntimeContext.phantom));

      expect(result.isError).toBe(false);
      expect(result.text).toBe("Preview for site-plan");
      expect(result.structured).toEqual({
        width: 728,
        height: 1200,
        screenshot: { mimeType: "image/png", width: 728, height: 1200 },
      });
      expect(JSON.stringify(result.structured)).not.toContain(PIXEL_B64);
      expect(result.content).toEqual([
        { type: "text", text: "Preview for site-plan" },
        { type: "image", mediaType: "image/png", data: PIXEL_B64 },
        { type: "file", mediaType: "application/pdf", data: PDF_B64, fileName: "plan.pdf" },
      ]);
    }),
  );

  test.effect("MCP text keeps blank lines and its position around the first media block", () =>
    Effect.sync(() => {
      const prefix = [
        { type: "text" as const, text: "first" },
        { type: "text" as const, text: "" },
      ];
      const last = { type: "text" as const, text: "last" };
      const plain = mcpToolResult(new McpSchema.CallToolResult({ content: [...prefix, last] }));
      expect(plain.text).toBe("first\n\nlast");
      expect(plain).not.toHaveProperty("content");
      const mixed = mcpToolResult(
        new McpSchema.CallToolResult({
          content: [
            ...prefix,
            { type: "image", mimeType: "image/png", data: base64ToBytes(PIXEL_B64) },
            last,
          ],
        }),
      );
      expect(mixed.text).toBe(plain.text);
      expect(mixed.content).toEqual([
        ...prefix,
        { type: "image", mediaType: "image/png", data: PIXEL_B64 },
        last,
      ]);
    }),
  );

  test.effect("mcpToolResult handles audio, image resources, text resources, errors, and plain JSON safety", () =>
    Effect.sync(() => {
      // Plain JSON with a fake brand string must never impersonate a ToolOutput envelope.
      expect(AI.isToolOutput({ "~alchemy/AI/ToolOutput": true, value: 1, content: [] })).toBe(false);

      const audio = mcpToolResult(
        new McpSchema.CallToolResult({
          isError: true,
          structuredContent: { code: "E_MEDIA" },
          content: [
            { type: "audio", mimeType: "audio/wav", data: base64ToBytes(PDF_B64) },
            {
              type: "resource",
              resource: {
                uri: "file:///case/thumb.png",
                mimeType: "image/png",
                blob: base64ToBytes(PIXEL_B64),
              },
            },
            {
              type: "resource",
              resource: {
                uri: "file:///case/note.txt",
                mimeType: "text/plain",
                text: "inline note",
              },
            },
          ],
        }),
      );
      expect(audio.isError).toBe(true);
      expect(audio.text).toBe("inline note");
      expect(audio.structured).toBeUndefined();
      expect(audio.content).toEqual([
        { type: "file", mediaType: "audio/wav", data: PDF_B64 },
        { type: "image", mediaType: "image/png", data: PIXEL_B64 },
        { type: "text", text: "inline note" },
      ]);

      const structuredOnly = mcpToolResult(
        new McpSchema.CallToolResult({
          isError: false,
          structuredContent: { ok: 42 },
          content: [],
        }),
      );
      expect(structuredOnly.text).toBe('{"ok":42}');
      expect(structuredOnly.content).toBeUndefined();
    }),
  );

  test.effect("HostTools preserves multimodal content for AI.Tool and MCP servers", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const resolved = yield* resolveHostTools({
        engine: "test",
        harness: "TestHarness",
        codingTools: "TestCodingTools",
        where: "in test",
        tools: [PreviewTool, FakeMcp],
        scope,
      }).pipe(Effect.provide(FakeMcp.layer(fakeMcpClient)));

      const session = resolved.forSession([PreviewTool, FakeMcp]);
      const directResult = yield* session.call("preview", { label: "roof" }, fakeServices());
      expect(directResult.content).toHaveLength(3);
      expect(directResult.content?.[1]).toEqual({
        type: "image",
        mediaType: "image/png",
        data: PIXEL_B64,
      });
      expect(JSON.stringify(directResult.structured)).not.toContain(PIXEL_B64);

      const mcpResult = yield* session.call("fake_snapshot", {}, fakeServices());
      expect(mcpResult.text).toBe("captured");
      expect(mcpResult.content).toEqual([
        { type: "text", text: "captured" },
        { type: "image", mediaType: "image/png", data: PIXEL_B64 },
        { type: "file", mediaType: "application/pdf", data: PDF_B64, fileName: "doc.pdf" },
      ]);
      yield* Scope.close(scope, Exit.void);
    }).pipe(Effect.provide(RuntimeContext.phantom)),
  );

  test.effect("Pi tool registration, MCP adapter, and provider preserve image blocks", () =>
    Effect.gen(function* () {
      const reg = toRegistration(
        PreviewTool.toolName,
        PreviewTool.spec,
        PreviewTool.handler,
        (effect, services) =>
          Effect.runPromiseExit(
            effect.pipe(Effect.provideContext(services), Effect.provide(RuntimeContext.phantom)),
          ),
        () => ({
          get: () => Effect.succeed(undefined),
          put: () => Effect.void,
          swap: () => Effect.succeed(false),
        }),
      );
      const piResult = yield* Effect.promise(() =>
        reg.execute!(
          { label: "facade" },
          { conversationId: 1, callId: "c1" } as never,
          {} as never,
        ),
      );
      expect(piResult.isError).toBeUndefined();
      expect(piResult.structuredOutput).toEqual({
        width: 728,
        height: 1200,
        screenshot: { mimeType: "image/png", width: 728, height: 1200 },
      });
      expect(piResult.output).toEqual([
        { type: "text", text: "Preview for facade" },
        { type: "image", mimeType: "image/png", data: PIXEL_B64 },
        { type: "text", text: "[file plan.pdf (application/pdf)]" },
      ]);

      const mcpClient = yield* Effect.scoped(
        Layer.build(fakeMcpClient).pipe(Effect.map(Context.get(McpClient.McpClient))),
      );
      const mcpRegs = yield* mcpRegistrations("fake", mcpClient, (effect) =>
        Effect.runPromiseExit(effect),
      );
      const mcpPiResult = yield* Effect.promise(() =>
        mcpRegs[0]!.execute!({}, {} as never, {} as never),
      );
      expect(mcpPiResult.output).toEqual([
        { type: "text", text: "captured" },
        { type: "image", mimeType: "image/png", data: PIXEL_B64 },
        { type: "text", text: "[file doc.pdf (application/pdf)]" },
      ]);

      const prompt = promptOf(
        [
          {
            role: "toolResult",
            toolCallId: "c1",
            toolName: "preview",
            content: piResult.output!,
            isError: false,
            timestamp: 1,
          },
        ],
        "test",
      ) as Array<{
        role: string;
        content: Array<{
          type: string;
          modelOutput?: Array<{ type: string; mediaType?: string; data?: string; text?: string }>;
        }>;
      }>;
      expect(prompt[0]!.content[0]!.modelOutput).toEqual([
        { type: "text", text: "Preview for facade" },
        { type: "file", mediaType: "image/png", data: PIXEL_B64 },
        { type: "text", text: "[file plan.pdf (application/pdf)]" },
      ]);
    }),
  );

  test.effect("OpenCode chat bridge preserves multimodal tool and file parts", () =>
    Effect.gen(function* () {
      const prompts: Prompt.Prompt[] = [];
      const lm = yield* LanguageModel.make({
        generateText: () => Effect.die("unused"),
        streamText: ({ prompt }) => {
          prompts.push(prompt);
          return Stream.make<Array<Response.StreamPartEncoded>>(
            { type: "text-start", id: "t1" },
            { type: "text-delta", id: "t1", delta: "ok" },
            { type: "text-end", id: "t1" },
            {
              type: "finish",
              reason: "stop",
              usage: Response.Usage.make({
                inputTokens: { total: 1, uncached: 1, cacheRead: undefined, cacheWrite: undefined },
                outputTokens: { total: 1, text: 1, reasoning: undefined },
              }),
            },
          );
        },
      });
      yield* openCodeComplete(lm, {
        model: "test",
        messages: [
          {
            role: "assistant",
            tool_calls: [
              { id: "c1", function: { name: "alchemy_preview", arguments: '{"label":"x"}' } },
            ],
          },
          {
            role: "tool",
            tool_call_id: "c1",
            content: [
              { type: "text", text: "Preview meta" },
              { type: "image_url", image_url: { url: `data:image/png;base64,${PIXEL_B64}` } },
            ],
          },
          {
            role: "user",
            content: [
              { type: "text", text: "Attached pdf" },
              {
                type: "file",
                file: {
                  file_data: `data:application/pdf;base64,${PDF_B64}`,
                  filename: "plan.pdf",
                },
              },
            ],
          },
        ],
      });
      const toolMsg = prompts[0]!.content.find((m) => m.role === "tool");
      expect(toolMsg?.content[0]).toMatchObject({
        type: "tool-result",
        id: "c1",
        name: "alchemy_preview",
        modelOutput: [
          { type: "text", text: "Preview meta" },
          { type: "file", mediaType: "image/png", data: PIXEL_B64 },
        ],
      });
      const userMsg = prompts[0]!.content.find((m) => m.role === "user");
      expect(userMsg?.content).toContainEqual(
        expect.objectContaining({
          type: "file",
          mediaType: "application/pdf",
          data: PDF_B64,
          fileName: "plan.pdf",
        }),
      );
    }),
  );
});
