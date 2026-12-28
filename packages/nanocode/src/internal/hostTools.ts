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
import type { AST, Objects } from "effect/SchemaAST";
import type { Contracts } from "nanocode-ts";
import { failure } from "../Runtime.ts";
import { makeParameterSnapshots, maxSnapshotChars } from "./parameterSnapshots.ts";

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

// Effect can read a child more than once. Leave accessor-backed collections
// and entries to the converter without invoking their getters here.
const ownValue = <T extends object, K extends keyof T>(source: T, key: K): T[K] | undefined =>
  Object.getOwnPropertyDescriptor(source, key)?.value;

const isUnset = (source: object, key: PropertyKey): boolean => {
  const field = Object.getOwnPropertyDescriptor(source, key);
  return !!field && "value" in field && field.value === undefined;
};

const hasObjectTag = (ast: AST): ast is Objects => ownValue(ast, "_tag") === "Objects";

// Optional Int fields share the built-in check. Its array identity alone
// doesn't tell us whether the conversion hook or its metadata has changed.
const intChecks = ownValue(Schema.Int.ast, "checks");
const intCheck = intChecks && ownValue(intChecks, 0);
const intMetadata = Object.entries(intCheck?.annotations ?? {});
const intRepresentation = intCheck?.annotations?.representation;

const isBuiltinInt = (checks: NonNullable<AST["checks"]>): boolean => {
  if (!intCheck || checks !== intChecks || checks.length !== 1 || ownValue(checks, 0) !== intCheck)
    return false;
  const annotations = Object.getOwnPropertyDescriptor(intCheck, "annotations")?.value;
  return (
    annotations != null &&
    intRepresentation != null &&
    !("schemas" in intRepresentation) &&
    Object.getPrototypeOf(annotations) === Object.prototype &&
    Reflect.ownKeys(annotations).length === intMetadata.length &&
    intMetadata.every(
      ([key, value]) => Object.getOwnPropertyDescriptor(annotations, key)?.value === value,
    )
  );
};

// Recheck the JSON-relevant parts on every reuse. Field names and literal
// values occupy their own slots, and child counts delimit objects and unions.
// Fall back to Effect for custom checks, accessors and richer annotations.
const parameterShape = (root: AST, schema: Schema.Top): string | undefined => {
  const parts: Array<string | number> = [];
  const seen = new Set<AST>();
  let descriptionChars = 0;
  const child = (parent: object | undefined, key: PropertyKey): object | undefined =>
    parent && Object.getOwnPropertyDescriptor(parent, key)?.value;
  const visit = (ast: AST, source: object | undefined): boolean => {
    // Let Effect alone read dynamic tags, encodings and union options.
    // An extra read can change the schema or hide a later exception.
    const tag = ownValue(ast, "_tag");
    if (!tag || !isUnset(ast, "encoding")) return false;
    const context = Object.getOwnPropertyDescriptor(ast, "context");
    if (!context || !("value" in context)) return false;
    const checks = Object.getOwnPropertyDescriptor(ast, "checks");
    if (!checks || !("value" in checks) || (checks.value && !isBuiltinInt(checks.value)))
      return false;
    const annotations = Object.getOwnPropertyDescriptor(ast, "annotations");
    if (!annotations || !("value" in annotations)) return false;
    if (annotations.value) {
      if (Object.getPrototypeOf(annotations.value) !== Object.prototype) return false;
      const description = Object.getOwnPropertyDescriptor(annotations.value, "description")?.value;
      if (
        typeof description !== "string" ||
        description.length * 2 > maxSnapshotChars ||
        Reflect.ownKeys(annotations.value).length !== 1
      ) {
        return false;
      }
      descriptionChars += description.length;
      parts.push("description", description);
    }
    if (context.value) {
      // Reading an optional field's metadata here can change what Effect
      // sees on conversion, including examples shared with the caller.
      if (
        !isUnset(context.value, "annotations") ||
        ownValue(context.value, "isOptional") !== true ||
        ownValue(context.value, "isMutable") !== false ||
        child(source, "ast") !== ast
      ) {
        return false;
      }
      // Effect reads the original body behind an optional key. Verify the
      // source still produces this exact wrapper and only context differs.
      source = child(source, "schema");
      const original = child(source, "ast");
      if (
        !original ||
        !isUnset(original, "context") ||
        !Schema.isSchema(source) ||
        !isUnset(original, "encoding") ||
        Schema.optionalKey(source).ast !== ast
      ) {
        return false;
      }
      for (const key of Reflect.ownKeys(ast)) {
        if (key === "context") continue;
        const field = Object.getOwnPropertyDescriptor(original, key);
        const copy = Object.getOwnPropertyDescriptor(ast, key);
        if (
          !field ||
          !copy ||
          !("value" in field) ||
          !("value" in copy) ||
          field.value !== copy.value
        ) {
          return false;
        }
      }
      parts.push("optional");
    }
    if (checks.value) parts.push("integer");
    parts.push(tag);
    // Avoid expanding shared subtrees repeatedly.
    if (tag === "Objects" || tag === "Arrays" || tag === "Union") {
      if (seen.has(ast)) return false;
      seen.add(ast);
    }
    switch (ast._tag) {
      case "Objects": {
        const properties = ownValue(ast, "propertySignatures");
        if (!properties || ownValue(ast, "indexSignatures")?.length !== 0) return false;
        const fields = child(source, "fields");
        parts.push(properties.length);
        for (let i = 0; i < properties.length; i++) {
          const field = ownValue(properties, i);
          if (!field) return false;
          const name = ownValue(field, "name");
          const type = ownValue(field, "type");
          if (typeof name !== "string" || !type) return false;
          parts.push(name);
          if (!visit(type, child(fields, name))) return false;
        }
        return true;
      }
      case "Arrays": {
        const rest = ownValue(ast, "rest");
        if (ownValue(ast, "elements")?.length !== 0 || rest?.length !== 1) return false;
        const item = ownValue(rest, 0);
        return !!item && visit(item, child(source, "value"));
      }
      case "Union": {
        const types = ownValue(ast, "types");
        if (!types || !isUnset(ast, "options")) return false;
        const members = child(source, "members");
        parts.push(types.length);
        for (let i = 0; i < types.length; i++) {
          const type = ownValue(types, i);
          if (!type || !visit(type, child(members, i))) return false;
        }
        return true;
      }
      case "Literal": {
        // Only string literals, since JSON loses the sign of negative zero.
        const literal = Object.getOwnPropertyDescriptor(ast, "literal")?.value;
        if (typeof literal !== "string") return false;
        parts.push(literal);
        return true;
      }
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
  if (!visit(root, schema)) return undefined;
  // Flat structs are cheap to convert. Skip snapshots when storing their
  // descriptions twice would consume over half the per-schema budget.
  if (seen.size === 1 && descriptionChars * 2 > maxSnapshotChars / 2) return undefined;
  return JSON.stringify(parts);
};

// Effect can pass through examples, defaults and custom JSON Schema fragments
// by reference. Copy their JSON graph, preserving aliases and signed zero.
const independentParameters = (spec: ToolSpec): Contracts.HostTool["parameters"] => {
  const original = parametersJsonSchema(spec);
  const parameters = { ...original };
  const copies = new Map<object, Record<string, unknown> | unknown[]>([[original, parameters]]);
  const copy = (child: object) => {
    const known = copies.get(child);
    if (known) return known;
    const result = Array.isArray(child) ? [...child] : { ...child };
    if (Object.getPrototypeOf(child) === null) Object.setPrototypeOf(result, null);
    copies.set(child, result);
    return result;
  };
  // Map iteration includes newly discovered children, even in deep examples.
  for (const result of copies.values()) {
    if (Array.isArray(result)) {
      for (let i = 0; i < result.length; i++) {
        const child = result[i];
        if (child !== null && typeof child === "object") result[i] = copy(child);
      }
    } else {
      for (const key of Object.keys(result)) {
        const child = result[key];
        if (child !== null && typeof child === "object") result[key] = copy(child);
      }
    }
  }
  return parameters;
};

const parameterSchemas = makeParameterSnapshots();

const hostParameters = (spec: ToolSpec): Contracts.HostTool["parameters"] => {
  const schema: Schema.Top | undefined = Object.getOwnPropertyDescriptor(spec, "parameters")?.value;
  const ast: AST | undefined = schema && Object.getOwnPropertyDescriptor(schema, "ast")?.value;
  if (!schema || !ast || !hasObjectTag(ast)) {
    if (schema) parameterSchemas.delete(schema);
    return independentParameters(spec);
  }
  const properties = ownValue(ast, "propertySignatures");
  if (!properties?.length) {
    parameterSchemas.delete(schema);
    return properties && ownValue(ast, "indexSignatures")?.length === 0
      ? { ...parametersJsonSchema(spec) }
      : independentParameters(spec);
  }
  const cached = parameterSchemas.get(schema);
  // A bypass only disables reuse. Effect still reads the current schema
  // on every binding, even if it has changed since the failed admission.
  if (cached === "bypass") return independentParameters(spec);
  if (cached === undefined) {
    const parameters = independentParameters(spec);
    parameterSchemas.set(schema, null);
    return parameters;
  }
  const shape = parameterShape(ast, schema);
  if (shape === undefined || shape.length > maxSnapshotChars) {
    parameterSchemas.set(schema, "bypass");
    return independentParameters(spec);
  }
  if (cached && cached.shape !== shape) {
    parameterSchemas.delete(schema);
    return independentParameters(spec);
  }
  if (cached) return JSON.parse(cached.json);
  const parameters = { ...parametersJsonSchema(spec) };
  const json = JSON.stringify(parameters);
  parameterSchemas.set(schema, { shape, json });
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
