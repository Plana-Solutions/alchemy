import * as AI from "@alchemy.run/ai";
import { WorkerEnvironment } from "@alchemy.run/cloudflare/Workers/Worker";
import { CodeModeNative, HarnessLive } from "@alchemy.run/nanocode";
import { SqliteStorage } from "@alchemy.run/nanocode/Bun";
import { AgentSessions } from "@alchemy.run/nanocode/Cloudflare/AgentSessions";
import { makeToolService } from "@alchemy.run/nanocode/Cloudflare/ToolWorker";
import { describe, expect, test } from "@alchemy.run/test";
import { RuntimeContext } from "alchemy/RuntimeContext";
import { LanguageModel, Response, type Prompt } from "effect/ai";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Request from "effect/http/HttpServerRequest";
import * as HttpResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { itemOf } from "../../../nanocode/src/internal/history.ts";
import { runSharedCodeMode } from "../../../nanocode/src/internal/hostTools.ts";
import { pixel, Vision, vision, draw } from "./fixtures/Vision.ts";

const usage = Response.Usage.make({
  inputTokens: { total: 1, uncached: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
});

const PreviewMeta = Schema.Struct({
  width: Schema.Int,
  contentHeight: Schema.Int,
  screenshot: Schema.Struct({
    mimeType: Schema.Literal("image/png"),
    width: Schema.Int,
    height: Schema.Int,
  }),
});

const HtmlPreview = AI.Tool(
  "html_preview",
  {
    description: "Preview an HTML page.",
    parameters: Schema.Struct({ label: Schema.String }),
    success: PreviewMeta,
    replay: "safe",
    content: true,
  },
  ({ label }) =>
    Effect.succeed(
      AI.toolOutput(
        {
          width: 728,
          contentHeight: 900,
          screenshot: { mimeType: "image/png" as const, width: 728, height: 900 },
        },
        [
          { type: "text", text: JSON.stringify({ label, width: 728, contentHeight: 900 }) },
          { type: "image", mediaType: "image/png", data: pixel },
        ],
      ),
    ),
);

const Add = AI.Tool(
  "add",
  {
    description: "Add two numbers.",
    parameters: Schema.Struct({ a: Schema.Number, b: Schema.Number }),
    success: Schema.Struct({ sum: Schema.Number }),
    replay: "safe",
  },
  ({ a, b }) => Effect.succeed({ sum: a + b }),
);

const toolRequest =
  (service: Effect.Success<ReturnType<typeof makeToolService>>) => (path: string, body?: unknown) =>
    service.fetch.pipe(
      Effect.provideService(
        Request.HttpServerRequest,
        Request.fromWeb(
          new globalThis.Request(
            "https://tools/" + path,
            body === undefined ? {} : { method: "POST", body: JSON.stringify(body) },
          ),
        ),
      ),
      Effect.map((response) => HttpResponse.toWeb(response)),
    );

describe("Nanocode multimodal tools and dual Code Mode", { tags: ["unit", "provider:nanocode"] }, () => {
  test.effect(
    "direct AI.Tool with content:true sends a real image block to the model while keeping structured base64-free",
    () => {
      class Inspector extends AI.Process<Inspector>()("Inspector", {}) {}
      const process = Inspector.toLayer({
        description: "Inspect pages.",
      })`Use ${HtmlPreview}.`;
      const prompts: Prompt.Prompt[] = [];
      const model = Vision.layer(
        Layer.effect(
          LanguageModel.LanguageModel,
          LanguageModel.make({
            generateText: () => Effect.die("Expected stream"),
            streamText: ({ prompt }) => {
              prompts.push(prompt);
              const sawImage = prompt.content.some(
                (m) =>
                  m.role === "user" &&
                  m.content.some((p) => p.type === "file" && p.mediaType === "image/png"),
              );
              const sawTool = prompt.content.some((m) => m.role === "tool");
              if (sawTool) {
                return Stream.make<Array<Response.StreamPartEncoded>>(
                  { type: "text-start", id: "a" },
                  { type: "text-delta", id: "a", delta: sawImage ? "SAW IMAGE" : "NO IMAGE" },
                  { type: "text-end", id: "a" },
                  { type: "finish", reason: "stop", usage },
                );
              }
              return Stream.make<Array<Response.StreamPartEncoded>>(
                {
                  type: "tool-call",
                  id: "toolu_preview",
                  name: "html_preview",
                  params: { label: "hero" },
                },
                { type: "finish", reason: "tool-calls", usage },
              );
            },
          }),
        ),
        { images: true },
      );
      const live = process.pipe(
        Layer.provideMerge(
          Layer.mergeAll(HarnessLive, AI.DefaultModel(Vision), RuntimeContext.phantom),
        ),
        Layer.provideMerge(Layer.mergeAll(model, SqliteStorage(":memory:"))),
      );
      return Effect.gen(function* () {
        const reply = yield* (yield* Inspector).get("p1").prompt("Preview hero");
        expect(reply.text).toBe("SAW IMAGE");
        const imageParts = prompts[1]!.content.flatMap((m) =>
          m.role === "user" ? m.content.filter((p) => p.type === "file") : [],
        );
        expect(imageParts).toHaveLength(1);
        expect(imageParts[0]).toMatchObject({ mediaType: "image/png", data: pixel });
      }).pipe(Effect.provide(live));
    },
    { timeout: 10000 },
  );

  test.effect(
    "shared AI.CodeModeAsync mixes direct multimodal tools and AI.CodeMode(...) in direct orchestration",
    () => {
      class Mixed extends AI.Process<Mixed>()("Mixed", {}) {}
      const process = Mixed.toLayer({
        description: "Mix direct and programmed tools.",
      })`Use ${HtmlPreview} directly and ${AI.CodeMode(Add)} for math.`;
      const offeredTools: string[][] = [];
      const systems: string[] = [];
      let round = 0;
      const model = Vision.layer(
        Layer.effect(
          LanguageModel.LanguageModel,
          LanguageModel.make({
            generateText: () => Effect.die("Expected stream"),
            streamText: ({ prompt, tools }) => {
              round++;
              offeredTools.push(tools.map((t) => t.name).sort());
              systems.push(
                prompt.content
                  .filter((m) => m.role === "system")
                  .map((m) => m.content)
                  .join("\n"),
              );
              if (round === 1) {
                return Stream.make<Array<Response.StreamPartEncoded>>(
                  {
                    type: "tool-call",
                    id: "toolu_cm",
                    name: "codemode",
                    params: { code: "const r = await tools.add({ a: 19, b: 23 }); export default r.sum;" },
                  },
                  {
                    type: "tool-call",
                    id: "toolu_pv",
                    name: "html_preview",
                    params: { label: "card" },
                  },
                  { type: "finish", reason: "tool-calls", usage },
                );
              }
              const toolResults = prompt.content
                .flatMap((m) => (m.role === "tool" ? m.content : []))
                .filter((p) => p.type === "tool-result");
              const cmText = String(toolResults.find((p) => p.id === "toolu_cm")?.result ?? "");
              const sawImage = prompt.content.some(
                (m) =>
                  m.role === "user" &&
                  m.content.some((p) => p.type === "file" && p.mediaType === "image/png"),
              );
              return Stream.make<Array<Response.StreamPartEncoded>>(
                { type: "text-start", id: "a" },
                { type: "text-delta", id: "a", delta: `sum=${cmText.trim()} image=${sawImage}` },
                { type: "text-end", id: "a" },
                { type: "finish", reason: "stop", usage },
              );
            },
          }),
        ),
        { images: true },
      );
      const live = process.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            HarnessLive,
            AI.CodeModeAsync.pipe(Layer.provide(AI.EvalQuickJS())),
            AI.DefaultModel(Vision),
            RuntimeContext.phantom,
          ),
        ),
        Layer.provideMerge(Layer.mergeAll(model, SqliteStorage(":memory:"))),
      );
      return Effect.gen(function* () {
        const reply = yield* (yield* Mixed).get("m1").prompt("Compute and preview");
        expect(reply.text).toBe("sum=42 image=true");
        // Direct orchestration: no native `exec`, instead `codemode` + direct `html_preview`.
        expect(offeredTools[0]).toEqual(["codemode", "html_preview"]);
        expect(systems[0]).toContain("# Code mode");
        expect(systems[0]).toContain("add(");
      }).pipe(Effect.provide(live));
    },
    { timeout: 15000 },
  );

  test.effect(
    "AgentSessions + ToolWorker supports multimodal content:true and both CodeModeNative and shared AI.CodeModeAsync",
    () =>
      Effect.gen(function* () {
        class Planner extends AI.Process<Planner>()("Planner", {}) {}
        const mixedLayer = Planner.toLayer({
          description: "Planner",
        })`Use ${HtmlPreview} and ${AI.CodeMode(Add)}.`;

        const workerEnv = Layer.mergeAll(
          RuntimeContext.phantom,
          Layer.succeed(WorkerEnvironment, {}),
        );
        // 1. Native Code Mode (Hybrid) exposes direct tools via directCodeTools alongside AI.CodeMode(...)
        const nativeAgent = AgentSessions(
          "PlannerNative",
          mixedLayer,
          {
            main: import.meta.url,
            provider: "effect",
            model: Vision,
            token: Redacted.make("test"),
          },
          Layer.mergeAll(vision(draw), CodeModeNative),
        );
        const nativeService = yield* makeToolService(
          [],
          { declaration: nativeAgent.declaration! },
          Layer.mergeAll(vision(draw), CodeModeNative),
        ).pipe(Effect.provide(workerEnv));
        const nativeDeclRes = yield* toolRequest(nativeService)("declaration");
        const nativeDecl = (yield* Effect.promise(() => nativeDeclRes.json())) as {
          tools: Array<{ name: string; content?: boolean }>;
          codeMode: string;
          directCodeTools?: string[];
        };
        expect(nativeDecl.codeMode).toBe("native");
        expect(nativeDecl.directCodeTools).toEqual(["html_preview"]);
        expect(nativeDecl.tools.map((t) => t.name).sort()).toEqual(["add", "html_preview"]);
        expect(nativeDecl.tools.find((t) => t.name === "html_preview")?.content).toBe(true);

        // 2. Shared Code Mode (AI.CodeModeAsync + Eval) allows mixing direct multimodal tool + AI.CodeMode
        const sharedLive = Layer.mergeAll(
          vision(draw),
          AI.CodeModeAsync.pipe(Layer.provide(AI.EvalQuickJS())),
        );
        const sharedAgent = AgentSessions(
          "PlannerShared",
          mixedLayer,
          {
            main: import.meta.url,
            provider: "effect",
            model: Vision,
            token: Redacted.make("test"),
          },
          sharedLive,
        );
        const declaration = sharedAgent.declaration!;
        const service = yield* makeToolService([], { declaration }, sharedLive).pipe(
          Effect.provide(workerEnv),
        );
        const req = toolRequest(service);

        const declRes = yield* req("declaration");
        const decl = (yield* Effect.promise(() => declRes.json())) as {
          instructions: string;
          tools: Array<{ name: string; content?: boolean }>;
          codeMode: string;
        };
        expect(decl.codeMode).toBe("shared");
        expect(decl.instructions).toContain("# Code mode");
        expect(decl.tools.map((t) => t.name).sort()).toEqual(["codemode", "html_preview"]);
        expect(decl.tools.find((t) => t.name === "html_preview")?.content).toBe(true);

        const authority = {
          account_id: "acct",
          session_name: "Planner/s1",
          session_id: "sid",
        };
        // Direct multimodal tool call returns { content, structured_result } with base64 only in content
        const previewRes = yield* req("call", {
          authority,
          context: { call_id: "c1" },
          stateBinding: declaration.binding,
          name: "html_preview",
          input: { label: "plan" },
        });
        expect(previewRes.status).toBe(200);
        const previewBody = (yield* Effect.promise(() => previewRes.json())) as {
          content: Array<{ type: string; text?: string; image_url?: string }>;
          structured_result: Record<string, unknown>;
        };
        expect(previewBody.content).toEqual([
          { type: "input_text", text: JSON.stringify({ label: "plan", width: 728, contentHeight: 900 }) },
          { type: "input_image", image_url: `data:image/png;base64,${pixel}`, detail: "auto" },
        ]);
        expect(previewBody.structured_result).toEqual({
          width: 728,
          contentHeight: 900,
          screenshot: { mimeType: "image/png", width: 728, height: 900 },
        });
        expect(JSON.stringify(previewBody.structured_result)).not.toContain(pixel);

        // Shared codemode call executes JS against tools.add
        const cmRes = yield* req("call", {
          authority,
          context: { call_id: "c2" },
          stateBinding: declaration.binding,
          name: "codemode",
          input: { code: "const r = await tools.add({ a: 7, b: 8 }); export default r.sum;" },
        });
        expect(cmRes.status).toBe(200);
        expect(yield* Effect.promise(() => cmRes.json())).toBe("15");
      }),
    { timeout: 15000 },
  );

  test.effect(
    "shared AI.CodeModeEffect works on Nanocode with mixed direct + AI.CodeMode tools",
    () => {
      class EffectMixed extends AI.Process<EffectMixed>()("EffectMixed", {}) {}
      const process = EffectMixed.toLayer({
        description: "Mix Effect Code Mode and direct tools.",
      })`Use ${HtmlPreview} and ${AI.CodeMode(Add)}.`;
      let round = 0;
      const model = Vision.layer(
        Layer.effect(
          LanguageModel.LanguageModel,
          LanguageModel.make({
            generateText: () => Effect.die("Expected stream"),
            streamText: ({ prompt }) => {
              round++;
              if (round === 1) {
                return Stream.make<Array<Response.StreamPartEncoded>>(
                  {
                    type: "tool-call",
                    id: "toolu_eff",
                    name: "codemode",
                    params: {
                      code: "export default Effect.gen(function* () { const r = yield* tools.add({ a: 10, b: 32 }); return r.sum; });",
                    },
                  },
                  { type: "finish", reason: "tool-calls", usage },
                );
              }
              const result = prompt.content
                .flatMap((m) => (m.role === "tool" ? m.content : []))
                .find((p) => p.type === "tool-result");
              return Stream.make<Array<Response.StreamPartEncoded>>(
                { type: "text-start", id: "a" },
                { type: "text-delta", id: "a", delta: String(result?.result ?? "").trim() },
                { type: "text-end", id: "a" },
                { type: "finish", reason: "stop", usage },
              );
            },
          }),
        ),
        { images: true },
      );
      const live = process.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            HarnessLive,
            AI.CodeModeEffect.pipe(Layer.provide(AI.EvalQuickJS())),
            AI.DefaultModel(Vision),
            RuntimeContext.phantom,
          ),
        ),
        Layer.provideMerge(Layer.mergeAll(model, SqliteStorage(":memory:"))),
      );
      return Effect.gen(function* () {
        const reply = yield* (yield* EffectMixed).get("e1").prompt("Run effect code mode");
        expect(reply.text).toBe("42");
      }).pipe(Effect.provide(live));
    },
    { timeout: 15000 },
  );

  test.live(
    "shared Code Mode assigns distinct nested callIds and interrupts nested tools on cancellation",
    () =>
      Effect.gen(function* () {
        const codemode = yield* AI.CodeModeConvention;
        if (codemode.kind !== "shared") return yield* Effect.die("expected shared");
        const convention = yield* codemode.convention;
        const seenIds: string[] = [];
        const started = yield* Deferred.make<void>();
        const interrupted = yield* Deferred.make<void>();
        const declared = convention.program({
          tools: [
            {
              name: "record",
              description: "Record callId.",
              parameters: Schema.Struct({ n: Schema.Number }),
              success: Schema.String,
            },
            {
              name: "nullable",
              description: "Return null.",
              parameters: Schema.Struct({}),
              success: Schema.Null,
            },
            {
              name: "hang",
              description: "Wait until interrupted.",
              parameters: Schema.Struct({}),
              success: Schema.String,
            },
          ],
        });
        const programmed = [
          {
            callAs: "record",
            declared: { name: "record", callAs: "record", description: "", parameters: Schema.Struct({ n: Schema.Number }), success: Schema.String },
            call: (_args: unknown, id: string) =>
              Effect.sync(() => {
                seenIds.push(id);
                return { text: id, structured: id, isError: false };
              }),
          },
          {
            callAs: "nullable",
            declared: { name: "nullable", callAs: "nullable", description: "", parameters: Schema.Struct({}), success: Schema.Null },
            call: () => Effect.succeed({ text: "null", structured: null, isError: false }),
          },
          {
            callAs: "hang",
            declared: { name: "hang", callAs: "hang", description: "", parameters: Schema.Struct({}), success: Schema.String },
            call: () =>
              Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
              ),
          },
        ];
        const res = yield* runSharedCodeMode(
          declared.wrap,
          codemode.evaluator,
          programmed,
          { code: "const a = await tools.record({ n: 1 }); const b = await tools.record({ n: 2 }); const n = await tools.nullable({}); export default { a, b, isNull: n === null };" },
          "outer_1",
        );
        expect(res.isError).toBe(false);
        expect(JSON.parse(res.text)).toEqual({ a: "outer_1:1", b: "outer_1:2", isNull: true });
        expect(seenIds).toEqual(["outer_1:1", "outer_1:2"]);

        const fiber = yield* Effect.forkChild(
          runSharedCodeMode(
            declared.wrap,
            codemode.evaluator,
            programmed,
            { code: "export default await tools.hang({});" },
            "outer_2",
          ),
        );
        yield* Deferred.await(started);
        yield* Fiber.interrupt(fiber);
        yield* Deferred.await(interrupted);

        // Codex top-level array results and MCP-shaped structured_result stay base64-free in history.ts
        const codexItem = itemOf(
          {
            seq: 1,
            request_id: "r1",
            created_at: 1,
            event: {
              source: "agent",
              event: {
                type: "tool.result",
                payload: {
                  call_id: "c1",
                  tool: "html_preview",
                  status: "completed",
                  result: [
                    { type: "input_text", text: '{"width":728}' },
                    { type: "input_image", image_url: `data:image/png;base64,${pixel}` },
                  ],
                  structured_result: null,
                },
              },
            },
          } as never,
          new Set(),
        );
        expect(codexItem).toMatchObject({
          type: "tool",
          name: "html_preview",
          isError: false,
          output: '{"width":728}\n[image]',
        });
        expect(JSON.stringify(codexItem)).not.toContain(pixel);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            AI.CodeModeAsync.pipe(Layer.provide(AI.EvalQuickJS())),
            Layer.succeed(AI.ThreadStateStore, {
              get: () => Effect.succeed(undefined),
              put: () => Effect.void,
              delete: () => Effect.void,
            }),
            RuntimeContext.phantom,
          ),
        ),
      ),
    { timeout: 15000 },
  );
});
