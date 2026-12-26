import { CodeModeConvention } from "@alchemy.run/ai/CodeMode";
import * as Layer from "effect/Layer";

/**
 * Nanocode's own Code Mode: Nanocode runs programs in its own cells,
 * against its declarations of the tools.
 *
 * Nanocode's native Code Mode applies to the whole session, so list every
 * tool inside `AI.CodeMode(...)`. To mix direct tools with `AI.CodeMode(...)`,
 * provide `AI.CodeModeAsync` or `AI.CodeModeEffect` over an `AI.Eval` instead.
 *
 * **Example:** All tools inside Nanocode's native Code Mode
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
