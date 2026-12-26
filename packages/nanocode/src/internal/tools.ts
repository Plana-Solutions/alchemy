import { CodeModeConvention } from "@alchemy.run/ai/CodeMode";
import { CodingTools } from "@alchemy.run/ai/CodingTools";
import type { JsonSchema } from "@alchemy.run/ai/Declarations";
import { grantsOf, type SessionGrants } from "@alchemy.run/ai/Harness";
import { isMcpServer } from "@alchemy.run/ai/McpServer";
import { Sandbox, Sandboxes } from "@alchemy.run/ai/Sandbox";
import { CodingTools as SandboxCodingTools } from "@alchemy.run/ai/SandboxCodingTools";
import type { ThreadStateStore } from "@alchemy.run/ai/ThreadState";
import {
  isTool,
  isToolTag,
  mcpToolResult,
  ToolCall,
  type ToolResult,
  type ToolTagService,
  callTool,
} from "@alchemy.run/ai/Tool";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import { McpClient } from "effect/ai";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import type { Contracts } from "nanocode-ts";
import { failure } from "../Runtime.ts";
import {
  describe,
  hostTools,
  namespaceOf,
  resolveHostTool,
  runSharedCodeMode,
  sharedCodeModeInstructions,
  sharedCodeModeSpec,
  toNanocodeContent,
  type NanocodeContent,
  type ProgrammedTool,
} from "./hostTools.ts";
import { sessionSandbox } from "./sessionSandbox.ts";
import { workspaceHost } from "./workspace.ts";

interface ToolOutput {
  text: string;
  content?: NanocodeContent[];
  structured?: unknown;
}

interface Tool {
  spec: Contracts.HostTool;
  call: (
    input: unknown,
    id: string,
  ) => Effect.Effect<ToolOutput, unknown, RuntimeContext | ThreadStateStore>;
}

const resolveMcp = Effect.fn(function* (
  ref: unknown,
  session: string,
  cache: Map<unknown, { readonly direct: readonly Tool[]; readonly programmed: readonly ProgrammedTool[] }>,
) {
  const existing = cache.get(ref);
  if (existing !== undefined) return existing;
  if (!isMcpServer(ref)) return yield* failure("Unsupported Nanocode tool");
  const { client } = yield* ref;
  const mcp = Context.get(yield* Layer.build(client), McpClient.McpClient);
  const listed = yield* mcp.listTools();
  const direct: Tool[] = [];
  const programmed: ProgrammedTool[] = [];
  for (const t of listed) {
    const callAs = ref.serverName + "_" + t.name;
    const invoke = (input: unknown, callId: string): Effect.Effect<ToolResult, unknown, RuntimeContext> =>
      mcp
        .callTool({
          tool: t,
          arguments: input as Record<string, unknown>,
        })
        .pipe(
          Effect.map(mcpToolResult),
          Effect.provideService(ToolCall, { conversationId: session, callId }),
        );
    direct.push({
      spec: {
        name: callAs,
        parameters: t.inputSchema,
        description: t.description ?? t.name,
        effect: "external",
        content: true,
      },
      call: (input, callId) =>
        Effect.gen(function* () {
          const result = yield* invoke(input, callId);
          if (result.isError) return yield* failure(result.text);
          const content =
            result.content !== undefined && result.content.length > 0
              ? toNanocodeContent(result.content)
              : result.text
                ? [{ type: "input_text" as const, text: result.text }]
                : [];
          return { text: result.text, content, structured: result.structured };
        }),
    });
    programmed.push({
      callAs,
      namespace: ref.serverName,
      declared: {
        name: t.name,
        callAs,
        description: t.description ?? t.title ?? t.name,
        parameters: t.inputSchema as JsonSchema,
        ...(t.outputSchema === undefined ? {} : { success: t.outputSchema as JsonSchema }),
      },
      call: (input, callId) => invoke(input, callId),
    });
  }
  const entry = { direct, programmed };
  cache.set(ref, entry);
  return entry;
});

const resolveDirect = Effect.fn(function* (
  ref: unknown,
  session: string,
  sandbox: Sandbox["Service"],
  mcpCache: Map<unknown, { readonly direct: readonly Tool[]; readonly programmed: readonly ProgrammedTool[] }>,
): Effect.fn.Return<readonly Tool[], unknown, RuntimeContext | Scope.Scope> {
  if (isMcpServer(ref)) {
    return (yield* resolveMcp(ref, session, mcpCache)).direct;
  }
  if (!isToolTag(ref) && !isTool(ref)) return yield* failure("Unsupported Nanocode tool");
  const { spec, handler } = yield* resolveHostTool(ref);
  return [
    {
      spec: describe(ref.toolName, spec),
      call: (input, callId) =>
        Effect.gen(function* () {
          const call = callTool(spec, handler, input).pipe(
            Effect.provideService(ToolCall, { conversationId: session, callId }),
          );
          const result = yield* Effect.provideService(call, Sandbox, sandbox);
          if (result.isError) return yield* failure(result.text);
          if (spec.content) {
            const content =
              result.content !== undefined && result.content.length > 0
                ? toNanocodeContent(result.content)
                : [{ type: "input_text" as const, text: result.text }];
            return { text: result.text, content, structured: result.structured };
          }
          return { text: result.text, structured: result.structured };
        }),
    },
  ];
});

const resolveProgrammed = Effect.fn(function* (
  ref: unknown,
  session: string,
  sandbox: Sandbox["Service"],
  mcpCache: Map<unknown, { readonly direct: readonly Tool[]; readonly programmed: readonly ProgrammedTool[] }>,
): Effect.fn.Return<readonly ProgrammedTool[], unknown, RuntimeContext | Scope.Scope> {
  if (isMcpServer(ref)) {
    return (yield* resolveMcp(ref, session, mcpCache)).programmed;
  }
  if (!isToolTag(ref) && !isTool(ref)) return yield* failure("Unsupported Nanocode tool");
  const { spec, handler } = yield* resolveHostTool(ref);
  const callAs = ref.toolName;
  return [
    {
      callAs,
      declared: {
        name: ref.toolName,
        callAs,
        description: spec.description,
        parameters: spec.parameters,
        success: spec.success,
        ...(spec.failure === undefined ? {} : { failure: spec.failure }),
      },
      call: (input, callId) =>
        callTool(spec, handler, input).pipe(
          Effect.provideService(ToolCall, { conversationId: session, callId }),
          Effect.provideService(Sandbox, sandbox),
        ),
    },
  ];
});

export const toolset = Effect.fn(function* (
  refs: readonly unknown[],
  session: string,
  key: string,
  sandboxes: Sandboxes["Service"] | undefined,
  grants: readonly SessionGrants[],
  root: string | undefined,
  cwd: string | undefined,
) {
  const context = yield* Effect.context<RuntimeContext | ThreadStateStore>();
  const sandbox = yield* sessionSandbox(sandboxes, key, grantsOf(grants, session));
  const { listed, direct: directSet, programs: programSet, codeMode, mixed } = hostTools(refs);

  let mode: "none" | "native" | "shared" = "none";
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
      return yield* failure(
        "Provide Nanocode.CodeModeNative, AI.CodeModeAsync, or AI.CodeModeEffect to use AI.CodeMode.",
      );
    }
    if (given.value.kind === "native") {
      if (given.value.engine !== "nanocode") {
        return yield* failure(
          `Nanocode was given ${given.value.engine}'s code mode, which only runs on that harness. Provide Nanocode.CodeModeNative, AI.CodeModeAsync, or AI.CodeModeEffect.`,
        );
      }
      mode = "native";
    } else {
      mode = "shared";
      shared = given.value;
    }
  }

  const mcpCache = new Map<
    unknown,
    { readonly direct: readonly Tool[]; readonly programmed: readonly ProgrammedTool[] }
  >();

  // In native mode all listed tools go to Nanocode directly; in shared mode only non-CodeMode tools do.
  const directRefs = new Set(mode === "shared" ? directSet : listed);
  const allCoding = CodingTools.tools.filter((tag) => listed.has(tag));
  const coding = CodingTools.tools.filter((tag) => directRefs.has(tag));
  const native = coding.filter((tag: Context.Key<unknown, ToolTagService>) => {
    const impl = Context.getUnsafe(context, tag);
    return impl.kind === "native" && impl.engine === "nanocode";
  });
  // A workspace exposes the backend's whole tool set, even with an explicit root.
  const full = native.length === CodingTools.tools.length;
  const useWorkspace = full || (allCoding.length === 0 && !!root);
  for (const tag of native) directRefs.delete(tag);

  const resolveTool = (ref: unknown) => resolveDirect(ref, session, sandbox, mcpCache);
  const resolvedByRef = yield* Effect.forEach(directRefs, (ref) =>
    Effect.map(resolveTool(ref), (resolved) => ({ ref, resolved })),
  );
  const direct = resolvedByRef.flatMap(({ resolved }) => resolved);
  const directCodeTools: string[] = [];
  if (mode === "native" && mixed) {
    const NATIVE_WORKSPACE_TOOL_NAME: Record<string, string> = {
      bash: "Bash",
      read: "Read",
      edit: "Edit",
      write: "Write",
      grep: "Grep",
      glob: "Glob",
    };
    for (const { ref, resolved } of resolvedByRef) {
      if (!directSet.has(ref)) continue;
      for (const tool of resolved) {
        if (!directCodeTools.includes(tool.spec.name)) directCodeTools.push(tool.spec.name);
      }
    }
    for (const tag of native) {
      if (!directSet.has(tag)) continue;
      const name = full ? (NATIVE_WORKSPACE_TOOL_NAME[tag.toolName] ?? tag.toolName) : tag.toolName;
      if (!directCodeTools.includes(name)) directCodeTools.push(name);
    }
  }
  if (native.length && !full) {
    if (!sandboxes) return yield* failure("Provide AI.Sandboxes to use coding tools");
    const subset = yield* Effect.forEach(native, resolveTool).pipe(
      Effect.provide(SandboxCodingTools),
      Effect.provideService(Sandboxes, sandboxes),
    );
    direct.push(...subset.flat());
  }

  let programsInstructions: string | undefined;
  if (mode === "shared" && shared !== undefined && programSet.size > 0) {
    const convention = yield* shared.convention.pipe(Effect.mapError(failure));
    const programRefs = new Set(programSet);
    const nativeProgramCoding = CodingTools.tools.filter((tag) => {
      if (!programRefs.has(tag)) return false;
      const impl = Context.getUnsafe(context, tag as unknown as Context.Key<unknown, ToolTagService>);
      return impl.kind === "native" && impl.engine === "nanocode";
    });
    for (const tag of nativeProgramCoding) programRefs.delete(tag);
    const resolveProgram = (ref: unknown) => resolveProgrammed(ref, session, sandbox, mcpCache);
    const programmed = (yield* Effect.forEach(programRefs, resolveProgram)).flat();
    if (nativeProgramCoding.length > 0) {
      if (!sandboxes) return yield* failure("Provide AI.Sandboxes to use coding tools in AI.CodeMode");
      const subset = yield* Effect.forEach(nativeProgramCoding, resolveProgram).pipe(
        Effect.provide(SandboxCodingTools),
        Effect.provideService(Sandboxes, sandboxes),
      );
      programmed.push(...subset.flat());
    }
    const seenProgramNames = new Set<string>();
    for (const tool of programmed) {
      if (seenProgramNames.has(tool.callAs))
        return yield* failure("Duplicate Nanocode tool name: " + tool.callAs);
      seenProgramNames.add(tool.callAs);
    }
    const declared = convention.program(namespaceOf(programmed));
    programsInstructions = sharedCodeModeInstructions(convention, declared.declarations);
    direct.push({
      spec: sharedCodeModeSpec(convention),
      call: (input, callId) =>
        Effect.gen(function* () {
          const result = yield* runSharedCodeMode(
            declared.wrap,
            shared!.evaluator,
            programmed,
            input,
            callId,
          );
          if (result.isError) return yield* failure(result.text);
          return { text: result.text };
        }),
    });
  }

  const handlers = new Map(direct.map((tool) => [tool.spec.name, tool]));
  if (handlers.size !== direct.length) return yield* failure("Duplicate Nanocode tool name");
  const run = Effect.runPromiseWith(context);
  const tools: NonNullable<Contracts.RuntimeOptions["tools"]> = {
    async call(name, input, signal, { call_id: callId }) {
      signal.throwIfAborted();
      const handler = handlers.get(name);
      if (!handler) throw new Error("Unknown tool " + name);
      const { text, content, structured } = await run(handler.call(input, callId), { signal });
      if (content)
        return {
          content,
          ...(structured === undefined ? {} : { structured_result: structured }),
        };
      return structured === undefined ? text : structured;
    },
  };
  return {
    specs: direct.map(({ spec }) => spec),
    tools,
    codeMode: mode,
    directCodeTools,
    programsInstructions,
    workspace: useWorkspace ? yield* workspaceHost(sandbox, root ?? cwd) : undefined,
  };
});
