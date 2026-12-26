import { CodeModeConvention } from "@alchemy.run/ai/CodeMode";
import * as Layer from "effect/Layer";

/**
 * Nanocode's own Code Mode: Nanocode runs programs in its own durable `exec` +
 * `wait` cells against its declarations of the tools.
 *
 * Tools listed inside `AI.CodeMode(...)` are callable from `exec` cells; tools
 * listed directly outside `AI.CodeMode(...)` are also exposed directly via
 * `direct_code_tools` (hybrid native Code Mode). To run Code Mode inside
 * Alchemy's shared evaluator instead, provide `AI.CodeModeAsync` or
 * `AI.CodeModeEffect` over an `AI.Eval` layer.
 *
 * **Example:** Hybrid native Code Mode (direct visual tool + Code Mode catalog)
 * ```typescript
 * const Live = Layer.mergeAll(
 *   Nanocode.HarnessLive,
 *   Nanocode.CodeModeNative,
 *   NanocodeCloudflare.DurableObjectStorage(),
 * );
 * ```
 *
 * @layer
 * @provides AI.CodeModeConvention
 */
export const CodeModeNative: Layer.Layer<CodeModeConvention> = Layer.succeed(CodeModeConvention, {
  kind: "native",
  engine: "nanocode",
});
