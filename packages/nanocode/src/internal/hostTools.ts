import {
  isCodeMode,
  renderEvaluation,
  type Convention,
  type Evaluator,
} from "@alchemy.run/ai/CodeMode";
import type { DeclaredNamespace, DeclaredTool } from "@alchemy.run/ai/Declarations";
import { isMcpServer } from "@alchemy.run/ai/McpServer";
import { toolHandler } from "@alchemy.run/ai/Process";
import type { ThreadStateStore } from "@alchemy.run/ai/ThreadState";
import {
  isTool,
  isToolGroup,
  isToolTag,
  parametersJsonSchema,
  type AnyTool,
  type AnyToolTag,
  type ToolContent,
  type ToolResult,
  type ToolSpec,
  type ToolTagService,
} from "@alchemy.run/ai/Tool";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { AST } from "effect/SchemaAST";
import type { Contracts } from "nanocode-ts";
import { failure } from "../Runtime.ts";

/** The harness's own tool that runs shared Code Mode programs. */
export const CODEMODE_TOOL = "codemode";

export type NanocodeContent =
  | { readonly type: "input_text"; readonly text: string }
  | { readonly type: "input_image"; readonly image_url: string; readonly detail: "auto" }
  | { readonly type: "input_file"; readonly file_data: string; readonly filename?: string };

export const toNanocodeContent = (blocks: ReadonlyArray<ToolContent>): NanocodeContent[] =>
  blocks.map((block): NanocodeContent => {
    if (block.type === "text") return { type: "input_text", text: block.text };
    if (block.type === "image")
      return {
        type: "input_image",
        image_url: `data:${block.mediaType};base64,${block.data}`,
        detail: "auto",
      };
    return {
      type: "input_file",
      file_data: `data:${block.mediaType};base64,${block.data}`,
      ...(block.fileName === undefined ? {} : { filename: block.fileName }),
    };
  });

export const nanocodeOutput = (spec: ToolSpec, result: ToolResult): unknown => {
  if (spec.content) {
    const content =
      result.content !== undefined && result.content.length > 0
        ? toNanocodeContent(result.content)
        : [{ type: "input_text" as const, text: result.text }];
    return {
      content,
      ...("structured" in result ? { structured_result: result.structured } : {}),
    };
  }
  return "structured" in result ? result.structured : result.text;
};

// Custom checks can supply a dynamic toJsonSchema callback. Only reuse plain
// data schemas, including the built-in integer check, with static metadata.
const hasStaticParameters = (root: AST): boolean => {
  const seen = new Set<AST>();
  const visit = (ast: AST): boolean => {
    if (seen.has(ast)) return true;
    seen.add(ast);
    if (ast.encoding || (ast.checks && ast.checks !== Schema.Int.ast.checks)) return false;
    if (ast.context?.annotations) return false;
    if (
      ast.annotations &&
      Object.keys(ast.annotations).some(
        (key) => key !== "description" && key !== "title" && key !== "identifier",
      )
    ) {
      return false;
    }
    switch (ast._tag) {
      case "Objects":
        return (
          ast.indexSignatures.length === 0 && ast.propertySignatures.every((p) => visit(p.type))
        );
      case "Arrays":
        return ast.elements.every(visit) && ast.rest.every(visit);
      case "Union":
        return ast.types.every(visit);
      case "Literal":
      case "String":
      case "Number":
      case "Boolean":
      case "Null":
      case "Undefined":
        return true;
      default:
        return false;
    }
  };
  return visit(root);
};

// A first use records only the schema identity. Keep a private template once
// it recurs, and give every host its own mutable graph, including nested fields.
const parameterSchemas = new WeakMap<Schema.Top, Contracts.HostTool["parameters"] | null>();

const hostParameters = (spec: ToolSpec): Contracts.HostTool["parameters"] => {
  // Empty structs are already cheap. Accessors can vary between reads.
  if (!Object.getOwnPropertyDescriptor(spec, "parameters")?.value) {
    return { ...parametersJsonSchema(spec) };
  }
  const schema = spec.parameters;
  const ast: AST | undefined = Object.getOwnPropertyDescriptor(schema, "ast")?.value;
  if (ast?._tag !== "Objects" || ast.propertySignatures.length === 0) {
    return { ...parametersJsonSchema(spec) };
  }
  const cached = parameterSchemas.get(schema);
  if (cached) return structuredClone(cached);
  const parameters = { ...parametersJsonSchema(spec) };
  if (cached === null) {
    const copy = structuredClone(parameters);
    parameterSchemas.set(schema, parameters);
    return copy;
  }
  if (hasStaticParameters(ast)) parameterSchemas.set(schema, null);
  return parameters;
};

export const describe = (name: string, spec: ToolSpec): Contracts.HostTool => ({
  name,
  description: spec.description,
  parameters: hostParameters(spec),
  effect: spec.replay === "safe" ? "idempotent" : "external",
  ...(spec.content ? { content: true } : {}),
});

/** Native Nanocode workspace tool names corresponding to Alchemy's `AI.CodingTools` tags. */
export const NATIVE_WORKSPACE_TOOL_NAME: Record<string, string> = {
  bash: "Bash",
  read: "Read",
  edit: "Edit",
  write: "Write",
  grep: "Grep",
  glob: "Glob",
};

export function hostTools(refs: readonly unknown[]) {
  const listed = new Set<unknown>();
  const direct = new Set<unknown>();
  const programs = new Set<unknown>();
  let grouped = false;
  const visit = (ref: unknown, inCodeMode: boolean) => {
    if (isCodeMode(ref)) {
      grouped = true;
      for (const tool of ref.tools) visit(tool, true);
    } else if (isToolGroup(ref)) {
      for (const tool of ref.tools) visit(tool, inCodeMode);
    } else {
      listed.add(ref);
      if (isTool(ref) || isToolTag(ref) || isMcpServer(ref)) {
        if (inCodeMode) programs.add(ref);
        else direct.add(ref);
      }
    }
  };
  for (const ref of refs) visit(ref, false);
  const codeMode = grouped || programs.size > 0;
  return { listed, direct, programs, codeMode, mixed: programs.size > 0 && direct.size > 0 };
}

export const resolveHostTool = Effect.fn(function* (ref: AnyTool | AnyToolTag) {
  const context = yield* Effect.context<never>();
  if (isToolTag(ref)) {
    const impl = Context.getUnsafe(context, ref as unknown as Context.Key<never, ToolTagService>);
    if (impl.kind === "native")
      return yield* failure("Cannot use " + impl.engine + " tool " + ref.toolName + " on Nanocode");
    return impl;
  }
  const spec: ToolSpec = ref.spec;
  return { spec, handler: yield* toolHandler(ref, context) };
});

export interface ProgrammedTool {
  readonly callAs: string;
  readonly namespace?: string;
  readonly declared: DeclaredTool;
  readonly call: (
    args: unknown,
    callId: string,
  ) => Effect.Effect<ToolResult, unknown, RuntimeContext | ThreadStateStore>;
}

export const namespaceOf = (
  programmed: ReadonlyArray<ProgrammedTool>,
): Omit<DeclaredNamespace, "name"> => {
  const namespaces = new Map<string, DeclaredTool[]>();
  for (const { declared, namespace } of programmed) {
    if (namespace === undefined) continue;
    namespaces.set(namespace, [...(namespaces.get(namespace) ?? []), declared]);
  }
  return {
    tools: programmed.flatMap(({ declared, namespace }) =>
      namespace === undefined ? [declared] : [],
    ),
    namespaces: [...namespaces].map(([name, tools]) => ({ name, tools })),
  };
};

export const sharedCodeModeSpec = (convention: Convention): Contracts.HostTool => ({
  name: CODEMODE_TOOL,
  description: convention.intro,
  parameters: {
    type: "object",
    properties: {
      code: { type: "string", description: "The program's source." },
    },
    required: ["code"],
  },
  effect: "external",
});

export const sharedCodeModeInstructions = (convention: Convention, declarations: string): string =>
  [
    "# Code mode",
    `The tools declared below are called only from programs, which the \`${CODEMODE_TOOL}\` tool runs.`,
    convention.heading,
    `\`\`\`ts\n${declarations}\n\`\`\``,
  ].join("\n\n");

export const runSharedCodeMode = (
  wrap: (code: string) => string,
  evaluator: Evaluator,
  programmed: ReadonlyArray<ProgrammedTool>,
  input: unknown,
  callId: string,
): Effect.Effect<{ readonly text: string; readonly isError: boolean }, never, RuntimeContext | ThreadStateStore> =>
  Effect.gen(function* () {
    const context = yield* Effect.context<RuntimeContext | ThreadStateStore>();
    const code = (input as { readonly code?: unknown } | null)?.code;
    const controller = new AbortController();
    let step = 0;
    const callable: Record<string, (args: unknown) => Promise<unknown>> = {};
    for (const tool of programmed) {
      if (Object.hasOwn(callable, tool.callAs)) {
        return yield* Effect.die(new Error("Duplicate Nanocode Code Mode tool name: " + tool.callAs));
      }
      callable[tool.callAs] = async (args: unknown) => {
        if (controller.signal.aborted) throw new Error("Tool call aborted");
        const nestedId = `${callId}:${++step}`;
        const result = await Effect.runPromiseWith(context)(tool.call(args ?? {}, nestedId), {
          signal: controller.signal,
        });
        if (result.isError) throw new Error(result.text);
        return "structured" in result && result.structured !== undefined
          ? result.structured
          : result.text;
      };
    }
    return renderEvaluation(
      yield* evaluator
        .run(wrap(typeof code === "string" ? code : ""), callable)
        .pipe(Effect.ensuring(Effect.sync(() => controller.abort()))),
    );
  }).pipe(
    Effect.catchCause((cause) => {
      if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
      const squashed = Cause.squash(cause);
      const message =
        squashed !== null && typeof squashed === "object" && "message" in squashed
          ? String((squashed as { message: unknown }).message)
          : String(squashed);
      return Effect.succeed({ text: message, isError: true });
    }),
  );
