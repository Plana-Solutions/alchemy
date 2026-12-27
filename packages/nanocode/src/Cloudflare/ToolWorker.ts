import { CodeModeConvention } from "@alchemy.run/ai/CodeMode";
import { CodingTools } from "@alchemy.run/ai/CodingTools";
import { isMcpServer } from "@alchemy.run/ai/McpServer";
import { around, needsAs } from "@alchemy.run/ai/Middleware";
import { resolveTool } from "@alchemy.run/ai/Process";
import { Sandbox, SandboxError, Sandboxes } from "@alchemy.run/ai/Sandbox";
import { CodingTools as SandboxTools } from "@alchemy.run/ai/SandboxCodingTools";
import { ThreadStateStore } from "@alchemy.run/ai/ThreadState";
import {
  callTool,
  isToolGroup,
  isToolTag,
  isTool,
  type ToolGroup,
  ToolCall,
  type AnyTool,
  type ChecksOf,
  type InlineTool,
  type ToolHandler,
  type ToolSpec,
} from "@alchemy.run/ai/Tool";
import type { Providers } from "@alchemy.run/cloudflare/Providers";
import { Worker, WorkerEnvironment } from "@alchemy.run/cloudflare/Workers/Worker";
import type { PlatformServices } from "alchemy/Platform";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as Response from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { Contracts } from "nanocode-ts";
import type { App } from "nanocode-ts/cloudflare";
import { ConfigurationError } from "../ConfigurationError.ts";
import { AuthorizationError, RecoveryError, storageError } from "../Errors.ts";
import { Actor, type DeclaredProcess, wireModel } from "../internal/declaredProcess.ts";
import { effectModel } from "../internal/effectModel.ts";
import { geminiModel, httpsOnly } from "../internal/endpoints.ts";
import {
  CODEMODE_TOOL,
  NATIVE_WORKSPACE_TOOL_NAME,
  describe,
  hostTools,
  nanocodeOutput,
  namespaceOf,
  resolveHostTool,
  runSharedCodeMode,
  sharedCodeModeInstructions,
  sharedCodeModeSpec,
  type ProgrammedTool,
} from "../internal/hostTools.ts";
import { pdfPagesClient } from "../internal/pdfPages.ts";
import { sessionSandbox } from "../internal/sessionSandbox.ts";
import { sessionObject, stateStore } from "../internal/sessionState.ts";
import {
  CurrentWorkspace,
  sessionSandboxes,
  workspaceForTool,
  workspaceRequest,
} from "../internal/toolSandbox.ts";

export type ToolWorker = Effect.Effect<Worker, never, Providers> & {
  readonly declaration?: DeclaredProcess;
  readonly recover: boolean;
  readonly definitions: Contracts.HostTool[];
  readonly pdfPages?: Worker | Effect.Effect<Worker, never, Providers>;
};

const noSandbox = Sandbox.of({
  exec: () => unavailable("exec"),
  readFile: () => unavailable("readFile"),
  readTextFile: () => unavailable("readTextFile"),
  writeFile: () => unavailable("writeFile"),
});
const unavailable = (operation: string) =>
  Effect.fail(
    new SandboxError({
      operation,
      code: "unavailable",
      message: "Enable the Nanocode agent workspace to use AI.Sandbox",
    }),
  );

type Member<T> = T extends ToolGroup<infer Nested> ? Member<Nested[number]> : T;
type Needs<T> = T extends { readonly "~requires": infer R }
  ? R
  : T extends InlineTool<string, infer S, any>
    ? ChecksOf<S>
    : never;
type Receipt<T> = T extends { readonly spec: infer Spec extends ToolSpec }
  ? Spec["success"]["Type"]
  : never;
type Call = Pick<App.HostToolCall, "authority" | "grant" | "context">;
export type Recover<A> = (
  call: Omit<App.HostToolCall, "input">,
) => Effect.Effect<
  { status: "running" | "unknown" } | { status: "confirmed"; receipt: A },
  RecoveryError,
  RuntimeContext | ThreadStateStore | ToolCall
>;
class Caller extends Context.Service<Caller, Call>()("Nanocode.HostToolCaller") {}

/** The account, session, grant and SDK call ID on a private tool invocation. */
export const currentToolCall = Effect.flatMap(Effect.serviceOption(Caller), (value) =>
  value._tag === "Some"
    ? Effect.succeed(value.value)
    : Effect.die(new Error("No active Nanocode host call")),
);

/**
 * Export this Worker from its own module and pass the declaration to Agent's tools.
 * Every middleware must have a layer here. The runner supplies the authenticated
 * grant through currentToolCall. The Worker has no public URL.
 */
export function ToolWorker<const T extends readonly (AnyTool | ToolGroup)[]>(
  id: string,
  options: {
    main: string;
    tools: T;
    /** Look up the original external receipt by account, session and call ID. Never dispatch the write again. */
    recover?: Recover<Receipt<Member<T[number]>>>;
  },
  live: Layer.Layer<
    Exclude<Needs<Member<T[number]>>, Sandboxes>,
    never,
    Worker | WorkerEnvironment | PlatformServices | Sandboxes
  >,
): ToolWorker {
  const flatten = (tool: unknown): AnyTool[] => {
    if (isToolGroup(tool)) return tool.tools.flatMap(flatten);
    if (!isTool(tool))
      throw new ConfigurationError({ message: "Expected an AI.Tool in Nanocode ToolWorker" });
    return [tool];
  };
  return declareToolWorker(id, options.tools.flatMap(flatten), options, live);
}

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

type Host = Worker | WorkerEnvironment | PlatformServices;

interface ServiceOptions<R> {
  declaration?: DeclaredProcess;
  /** The PdfPages Worker that converts PDFs for Effect models without `pdfs`. */
  pdfPages?: Worker | Effect.Effect<Worker, never, Providers>;
  recover?: Recover<unknown>;
  sandboxes?: Layer.Layer<Sandboxes, never, R>;
}

/** @internal */
export function declareToolWorker(
  id: string,
  tools: readonly AnyTool[],
  options: ServiceOptions<Host> & { main: string },
  live: Layer.Layer<never, never, Host | Sandboxes>,
): ToolWorker {
  const definitions = tools.map((tool) => describe(tool.toolName, tool.spec));
  if (new Set(definitions.map((d) => d.name)).size !== definitions.length)
    throw new ConfigurationError({ message: "Duplicate Nanocode tool name" });
  const implementation = makeToolService(tools, options, live);
  return Object.assign(Worker(id, { main: options.main, workersDev: false }, implementation), {
    definitions,
    declaration: options.declaration,
    recover: !!options.recover,
    pdfPages: options.pdfPages,
  });
}

const nativeDirectToolName = (tool: unknown, runnerWorkspace: boolean | undefined) => {
  if (!isTool(tool) && !isToolTag(tool)) return undefined;
  if (isToolTag(tool) && runnerWorkspace && CodingTools.tools.some((tag) => tag === tool)) {
    return NATIVE_WORKSPACE_TOOL_NAME[tool.toolName] ?? tool.toolName;
  }
  return tool.toolName;
};

/** The private Worker runs this service for both plain tools and process declarations. @internal */
export function makeToolService<R>(
  tools: readonly AnyTool[],
  options: ServiceOptions<R>,
  live: Layer.Layer<never, never, R | Sandboxes>,
) {
  const { declaration } = options;
  return Effect.flatMap(WorkerEnvironment, (env) =>
    Effect.gen(function* () {
      const context = yield* Effect.context<never>();
      const handlers = new Map<string, { spec: ToolSpec; handler: ToolHandler<ToolSpec> }>();
      const prepared = declaration ? yield* declaration.prepare(context) : undefined;
      const sandboxes: Sandboxes["Service"] = yield* Sandboxes;
      if (prepared?.grants.length && !options.sandboxes)
        return yield* Effect.die(
          new ConfigurationError({
            message: "Provide external sandboxes for Nanocode process grants",
          }),
        );
      const { listed, direct, programs, codeMode, mixed } = hostTools(prepared?.tools ?? tools);
      let resolvedCodeMode: "none" | "native" | "shared" = "none";
      let shared:
        | {
            readonly convention: Effect.Effect<
              import("@alchemy.run/ai/CodeMode").Convention,
              import("@alchemy.run/ai/CodeMode").CodeModeError
            >;
            readonly evaluator: import("@alchemy.run/ai/CodeMode").Evaluator;
          }
        | undefined;
      if (codeMode) {
        const given = Context.getOption(context, CodeModeConvention);
        if (Option.isNone(given)) {
          return yield* Effect.die(
            new ConfigurationError({
              message:
                "Provide Nanocode.CodeModeNative, AI.CodeModeAsync, or AI.CodeModeEffect to use AI.CodeMode",
            }),
          );
        }
        if (given.value.kind === "native") {
          if (given.value.engine !== "nanocode") {
            return yield* Effect.die(
              new ConfigurationError({
                message: `Nanocode was given ${given.value.engine}'s code mode, which only runs on that harness. Provide Nanocode.CodeModeNative, AI.CodeModeAsync, or AI.CodeModeEffect.`,
              }),
            );
          }
          resolvedCodeMode = "native";
        } else {
          resolvedCodeMode = "shared";
          shared = given.value;
        }
      }
      const resolveSingle = (tool: unknown) =>
        Effect.gen(function* () {
          if (
            isTool(tool) &&
            !declaration?.actorKeys.length &&
            needsAs(tool.spec.middleware, context)
          )
            return yield* Effect.die(
              new ConfigurationError({
                message: "Provide middleware for Nanocode tool " + tool.toolName,
              }),
            );
          // Declared processes already guard their tools. Plain Workers have no process compiler.
          return !prepared && isTool(tool)
            ? yield* resolveTool(tool, context, Actor)
            : yield* resolveHostTool(tool as AnyTool).pipe(Effect.orDie);
        });
      const directRefs = resolvedCodeMode === "shared" ? direct : listed;
      const runnerWorkspace =
        resolvedCodeMode === "shared" ? declaration?.sharedWorkspace : declaration?.nativeWorkspace;
      const directCodeTools: string[] = [];
      if (resolvedCodeMode === "native" && mixed) {
        for (const tool of direct) {
          if (isMcpServer(tool)) {
            return yield* Effect.die(
              new ConfigurationError({
                message: `Direct MCP server "${tool.serverName}" cannot be mixed with AI.CodeMode under Nanocode.CodeModeNative on Cloudflare; place it inside AI.CodeMode(...) or use AI.CodeModeAsync`,
              }),
            );
          }
          const name = nativeDirectToolName(tool, runnerWorkspace);
          if (name && !directCodeTools.includes(name)) directCodeTools.push(name);
        }
      }
      for (const tool of directRefs) {
        if (isMcpServer(tool) && declaration?.mcp.includes(tool.serverName)) continue;
        if (!isTool(tool) && !isToolTag(tool))
          return yield* Effect.die(
            new ConfigurationError({ message: "Unsupported Nanocode process tool" }),
          );
        if (isToolTag(tool) && runnerWorkspace && CodingTools.tools.some((tag) => tag === tool))
          continue;
        if (handlers.has(tool.toolName))
          return yield* Effect.die(
            new ConfigurationError({ message: "Duplicate Nanocode tool name" }),
          );
        handlers.set(tool.toolName, yield* resolveSingle(tool));
      }
      let sharedRunner:
        | {
            readonly spec: Contracts.HostTool;
            readonly instructions: string;
            readonly run: (
              input: unknown,
              callId: string,
              sandbox: Sandbox["Service"],
              service: { readonly conversationId: string; readonly callId: string },
              call: App.HostToolCall & { stateBinding?: string },
              as: unknown,
              workspace: { key: string; handle: Effect.Effect<any, any, any> } | undefined,
              store: ThreadStateStore["Service"],
            ) => Effect.Effect<{ readonly text: string; readonly isError: boolean }, never, RuntimeContext>;
          }
        | undefined;
      if (resolvedCodeMode === "shared" && shared !== undefined && programs.size > 0) {
        const convention = yield* shared.convention.pipe(
          Effect.mapError((cause) => new ConfigurationError({ message: cause.message })),
          Effect.orDie,
        );
        const programHandlers: Array<{
          readonly name: string;
          readonly spec: ToolSpec;
          readonly handler: ToolHandler<ToolSpec>;
        }> = [];
        const seenProgramNames = new Set<string>();
        for (const tool of programs) {
          if (isMcpServer(tool)) {
            return yield* Effect.die(
              new ConfigurationError({
                message:
                  "MCP server " +
                  tool.serverName +
                  " runs on the Nanocode runner and cannot be placed inside shared AI.CodeMode on AgentSessions. List it outside AI.CodeMode(...) or use Nanocode.CodeModeNative.",
              }),
            );
          }
          if (!isTool(tool) && !isToolTag(tool))
            return yield* Effect.die(
              new ConfigurationError({ message: "Unsupported Nanocode process tool" }),
            );
          if (seenProgramNames.has(tool.toolName))
            return yield* Effect.die(
              new ConfigurationError({ message: "Duplicate Nanocode tool name: " + tool.toolName }),
            );
          seenProgramNames.add(tool.toolName);
          const resolved = yield* resolveSingle(tool);
          programHandlers.push({ name: tool.toolName, ...resolved });
        }
        const declared = convention.program(
          namespaceOf(
            programHandlers.map(({ name, spec }): ProgrammedTool => ({
              callAs: name,
              declared: {
                name,
                callAs: name,
                description: spec.description,
                parameters: spec.parameters,
                success: spec.success,
                ...(spec.failure === undefined ? {} : { failure: spec.failure }),
              },
              call: () => Effect.die("unused"),
            })),
          ),
        );
        if (handlers.has(CODEMODE_TOOL))
          return yield* Effect.die(
            new ConfigurationError({ message: "Duplicate Nanocode tool name" }),
          );
        const evaluator = shared.evaluator;
        sharedRunner = {
          spec: sharedCodeModeSpec(convention),
          instructions: sharedCodeModeInstructions(convention, declared.declarations),
          run: (input, callId, sandbox, service, call, as, workspace, store) => {
            const programmed: ProgrammedTool[] = programHandlers.map(({ name, spec, handler }) => ({
              callAs: name,
              declared: {
                name,
                callAs: name,
                description: spec.description,
                parameters: spec.parameters,
                success: spec.success,
                ...(spec.failure === undefined ? {} : { failure: spec.failure }),
              },
              call: (args, nestedId) => {
                const nestedCall: App.HostToolCall & { stateBinding?: string } = {
                  ...call,
                  context: { ...call.context, call_id: nestedId },
                };
                const invoke = callTool(spec, handler, args).pipe(
                  Effect.provideService(ToolCall, {
                    conversationId: service.conversationId,
                    callId: nestedId,
                  }),
                  Effect.provideService(ThreadStateStore, store),
                  Effect.provideService(Caller, nestedCall),
                  Effect.provideService(Actor, as as any),
                  Effect.provideService(Sandbox, sandbox),
                );
                return workspace
                  ? Effect.provideService(invoke, CurrentWorkspace, workspace as any)
                  : invoke;
              },
            }));
            return runSharedCodeMode(declared.wrap, evaluator, programmed, input, callId).pipe(
              Effect.provideService(ThreadStateStore, store),
            );
          },
        };
      }
      const catalog = [
        ...Array.from(handlers, ([name, tool]) => describe(name, tool.spec)),
        ...(sharedRunner ? [sharedRunner.spec] : []),
      ];
      const convertPdf = pdfPagesClient(
        () => (env as { NANOCODE_PDF?: { fetch: typeof fetch } }).NANOCODE_PDF,
      );
      const limits = declaration?.effectModels
        ? Object.fromEntries(
            declaration.models.map((model) => {
              const { maxTokens, contextWindow } = Context.getUnsafe(context, model).options;
              return [
                wireModel(model, true),
                { maxTokens: maxTokens ?? 8192, contextWindow: contextWindow ?? 128000 },
              ];
            }),
          )
        : undefined;
      const actorFor = (authority: App.SessionAuthority) =>
        Effect.gen(function* () {
          if (!declaration) return;
          const { account_id, session_name } = authority;
          if (!session_name?.startsWith(declaration.name + "/"))
            return yield* Effect.die(
              new AuthorizationError({ message: "Missing Nanocode process", status: 403 }),
            );
          if (!declaration.actorKeys.length) return;
          const namespace = env[declaration.binding] as App.Env["SESSIONS"];
          const actor = yield* Effect.promise(() =>
            sessionObject(namespace, account_id, session_name).alchemyActor(),
          );
          if (!actor)
            return yield* Effect.die(
              new AuthorizationError({ message: "Missing Nanocode identity", status: 403 }),
            );
          return actor;
        });
      const sandboxKey = (namespace: App.Env["SESSIONS"], authority: App.SessionAuthority) =>
        namespace
          .idFromName(
            JSON.stringify([authority.account_id, authority.session_name, authority.session_id]),
          )
          .toString()
          .slice(0, 48);
      const dispatch = (raw: Request) =>
        Effect.gen(function* () {
          if (!declaration) return Response.empty({ status: 404 });
          if (new URL(raw.url).pathname === "/warm") return Response.empty({ status: 204 });
          const header = raw.headers.get("x-nanocode-model");
          if (!header) return Response.empty({ status: 403 });
          const decoded = decodeJson(header);
          if (Option.isNone(decoded)) return Response.empty({ status: 400 });
          const descriptor = decoded.value as App.ModelDispatch;
          const as = yield* actorFor(descriptor.authority);
          const gemini = descriptor.endpoint && geminiModel(new URL(descriptor.endpoint));
          const knownName =
            gemini ||
            (declaration.models.length === 1
              ? wireModel(declaration.models[0]!, declaration.effectModels)
              : undefined);
          // Only native egress needs the original body intact after model selection.
          const body =
            knownName === undefined
              ? yield* Effect.promise(() => (declaration.effectModels ? raw : raw.clone()).json())
              : undefined;
          const name = knownName ?? (body as { model?: string } | null)?.model;
          const model = declaration.models.find(
            (tag) => wireModel(tag, declaration.effectModels) === name,
          );
          if (!model) return Response.empty({ status: 403 });
          if (declaration.effectModels) {
            const service = Context.getUnsafe(context, model);
            return Response.fromWeb(
              yield* effectModel(raw, service, as, wireModel(model, true), convertPdf, body),
            );
          }
          const egress = env.MODEL_EGRESS as App.PrivateBinding;
          return yield* Effect.tryPromise(() => egress.fetch(raw)).pipe(
            Effect.orElseSucceed(() => new globalThis.Response(null, { status: 502 })),
            around(model.middleware, context, { name: "AI.Model/" + model.modelName, as }),
            Effect.map(Response.fromWeb),
            Effect.orElseSucceed(() => Response.empty({ status: 403 })),
          );
        }).pipe(Effect.catchCause(() => Effect.succeed(Response.empty({ status: 403 }))));
      return {
        fetch: Effect.gen(function* () {
          const request = yield* HttpServerRequest;
          const path = new URL(request.url, "http://tools").pathname;
          if (declaration && options.sandboxes && path === "/remove" && request.method === "POST") {
            const authority = (yield* request.json) as App.SessionAuthority;
            if (!authority.session_name?.startsWith(declaration.name + "/"))
              return Response.empty({ status: 403 });
            const namespace = env[declaration.binding] as App.Env["SESSIONS"];
            yield* Effect.mapError(
              // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- AI.Sandboxes leaves provider errors unknown. Map them to StorageError here.
              sandboxes.remove(sandboxKey(namespace, authority)),
              storageError,
            );
            return Response.empty({ status: 204 });
          }
          if (prepared && path === "/declaration" && request.method === "GET") {
            const baseInstructions = yield* prepared.instructions;
            return yield* Response.json({
              instructions: sharedRunner
                ? [baseInstructions, sharedRunner.instructions].filter(Boolean).join("\n\n")
                : baseInstructions,
              tools: catalog,
              limits,
              codeMode: resolvedCodeMode,
              ...(directCodeTools.length ? { directCodeTools } : {}),
            });
          }
          if (declaration && path === "/socket") return Response.fromWeb(httpsOnly());
          if (declaration && path === "/metrics") return yield* Response.json({ ok: true });
          if (declaration && (path === "/model" || path === "/warm"))
            return yield* dispatch(request.source as Request);
          if (request.method !== "POST" || (path !== "/call" && path !== "/recover"))
            return Response.empty({ status: 404 });
          const call = (yield* request.json) as App.HostToolCall & { stateBinding?: string };
          if (declaration && call.stateBinding !== declaration.binding)
            return Response.empty({ status: 403 });
          const tool = handlers.get(call.name);
          const isSharedCodeMode = call.name === CODEMODE_TOOL && sharedRunner !== undefined;
          if (!tool && !isSharedCodeMode) return Response.empty({ status: 404 });
          const { account_id, session_id, session_name } = call.authority;
          const as = yield* actorFor(call.authority);
          const service = { conversationId: session_id, callId: call.context.call_id };
          const store = stateStore((action) =>
            Effect.suspend(() => {
              const { stateBinding } = call;
              if (!stateBinding || !session_name)
                return Effect.die(
                  new ConfigurationError({ message: "Missing Nanocode session binding" }),
                );
              return Effect.promise((): Promise<string | boolean | undefined> =>
                sessionObject(env[stateBinding], account_id, session_name).alchemyState(action),
              );
            }),
          );
          if (path === "/recover") {
            if (!options.recover) return Response.empty({ status: 404 });
            if (call.name === CODEMODE_TOOL && sharedRunner)
              return Response.empty({ status: 204 });
            if (!tool) return Response.empty({ status: 404 });
            const found = yield* options.recover(call).pipe(
              around(tool.spec.middleware, context, { name: call.name, as }),
              Effect.mapError((cause) =>
                cause instanceof RecoveryError
                  ? cause
                  : new RecoveryError({ message: "Receipt lookup denied", cause }),
              ),
              Effect.provideService(ToolCall, service),
              Effect.provideService(ThreadStateStore, store),
              Effect.provideService(Caller, call),
            );
            if (found.status === "confirmed") {
              const success = tool.spec.success;
              const receipt =
                success.ast._tag === "Void"
                  ? "done"
                  : yield* Schema.encodeUnknownEffect(success as Schema.Codec<unknown, unknown>)(
                      found.receipt,
                    );
              return yield* Response.json(receipt ?? null);
            }
            return Response.empty({ status: found.status === "running" ? 202 : 204 });
          }

          const open = workspaceForTool(env, call.stateBinding, call.authority);
          const workspace = open
            ? { key: session_id, handle: yield* Effect.cached(open) }
            : undefined;
          let sandbox = noSandbox;
          if (options.sandboxes && declaration && session_name) {
            const namespace = env[declaration.binding] as App.Env["SESSIONS"];
            const key = sandboxKey(namespace, call.authority);
            const lease = workspaceRequest(() =>
              sessionObject(namespace, account_id, session_name).alchemyWorkspace(session_id),
            );
            sandbox = yield* sessionSandbox(sandboxes, key, prepared?.grants ?? [], lease);
          } else if (workspace) {
            sandbox = yield* sessionSandbox(sandboxes, session_id, []).pipe(
              Effect.provideService(CurrentWorkspace, workspace),
            );
          }
          if (isSharedCodeMode) {
            const result = yield* sharedRunner!.run(
              call.input,
              call.context.call_id,
              sandbox,
              service,
              call,
              as,
              workspace,
              store,
            );
            if (result.isError) return Response.text(result.text, { status: 422 });
            return yield* Response.json(result.text);
          }
          const invoke = callTool(tool!.spec, tool!.handler, call.input).pipe(
            Effect.provideService(ToolCall, service),
            Effect.provideService(ThreadStateStore, store),
            Effect.provideService(Caller, call),
            Effect.provideService(Actor, as),
            Effect.provideService(Sandbox, sandbox),
          );
          const result = yield* workspace
            ? Effect.provideService(invoke, CurrentWorkspace, workspace)
            : invoke;
          if (result.isError) return Response.text(result.text, { status: 422 });
          return yield* Response.json(nanocodeOutput(tool!.spec, result));
        }).pipe(Effect.catchCause(() => Effect.succeed(Response.empty({ status: 500 })))),
      };
    }).pipe(
      Effect.provide(
        Layer.merge(live, SandboxTools).pipe(
          Layer.provideMerge(options.sandboxes ?? sessionSandboxes),
        ),
      ),
    ),
  );
}
