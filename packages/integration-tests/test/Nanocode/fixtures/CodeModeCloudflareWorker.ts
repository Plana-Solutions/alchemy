import * as AI from "@alchemy.run/ai";
import * as AIAnthropic from "@alchemy.run/ai/Anthropic";
import * as AICloudflare from "@alchemy.run/ai/Cloudflare";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Nanocode from "@alchemy.run/nanocode";
import { DurableObjectStorage } from "@alchemy.run/nanocode/Cloudflare";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

/** Valid 64x64 solid vivid green (#00c83c) PNG. */
const GREEN_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAeElEQVR4nO3PQQkAMAzAwAqbfyarIvY4BoEIuMzc83de0IAWNKAFDWhBA1rQgBY0oAUNaEEDWtCAFjSgBQ1oQQNa0IAWNKAFDWhBA1rQgBY0oAUNaEEDWtCAFjSgBQ1oQQNa0IAWNKAFDWhBA1rQgBY0oAUNaMFbC2nVQPHMJ4BDAAAAAElFTkSuQmCC";

/** Valid 64x64 solid vivid blue (#1450f0) PNG. */
const BLUE_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAe0lEQVR4nO3PUQkAIBTAwBfCYPZPYQRD+HEIgwW4zdrn64YLGtCCBrSgAS1oQAsa0IIGtKABLWhACxrQgga0oAEtaEALGtCCBrSgAS1oQAsa0IIGtKABLWhACxrQgga0oAEtaEALGtCCBrSgAS1oQAsa0IIGtKABLXjsAnsIQTwCy7uFAAAAAElFTkSuQmCC";

class Claude extends AI.Model<Claude>()("claude") {}

const ClaudeLive = AIAnthropic.Model(Claude, {
  model: "claude-sonnet-5-5",
  images: true,
  parameters: { max_tokens: 1024 },
});

class Add extends AI.Tool<Add>()("add", {
  description: "Add two integers and return their sum.",
  parameters: Schema.Struct({ a: Schema.Number, b: Schema.Number }),
  success: Schema.Struct({ sum: Schema.Number }),
}) {}

const AddLive = Add.make(({ a, b }) => Effect.succeed({ sum: a + b }));

class InspectSwatch extends AI.Tool<InspectSwatch>()("inspect_swatch", {
  description:
    "Return a 64x64 PNG color swatch for a named slot as an image block. The metadata does not name the color; look at the returned image.",
  parameters: Schema.Struct({ slot: Schema.Literals(["alpha", "beta"]) }),
  success: Schema.Struct({ slot: Schema.String, width: Schema.Number, height: Schema.Number }),
  content: true,
}) {}

const InspectSwatchLive = InspectSwatch.make(({ slot }) => {
  const metadata = { slot, width: 64, height: 64 };
  const data = slot === "alpha" ? GREEN_PNG : BLUE_PNG;
  return Effect.succeed(
    AI.toolOutput(metadata, [
      { type: "text", text: JSON.stringify(metadata) },
      { type: "image", mediaType: "image/png", data },
    ]),
  );
});

class NativeAgent extends AI.Process<NativeAgent>()("NativeAgent", {}) {}
class HybridAgent extends AI.Process<HybridAgent>()("HybridAgent", {}) {}
class SharedAgent extends AI.Process<SharedAgent>()("SharedAgent", {}) {}

const BaseHarness = Nanocode.HarnessLive.pipe(Layer.provide(DurableObjectStorage()));
const DefaultClaude = AI.DefaultModel(Claude).pipe(Layer.provideMerge(ClaudeLive));

const NativeSessions = AICloudflare.DurableObjectSessions(
  NativeAgent.toLayer({
    description: "Uses Nanocode native Code Mode.",
  })`Use your code execution tool to call ${AI.CodeMode(Add)} and answer concisely.`.pipe(
    Layer.provide(Layer.mergeAll(BaseHarness, DefaultClaude, AddLive, Nanocode.CodeModeNative)),
  ),
);

const HybridSessions = AICloudflare.DurableObjectSessions(
  HybridAgent.toLayer({
    description:
      "Uses Nanocode hybrid native Code Mode (durable exec+wait alongside a direct multimodal tool).",
  })`Use ${AI.CodeMode(Add)} inside code execution for arithmetic and call ${InspectSwatch} directly to view swatches.`.pipe(
    Layer.provide(
      Layer.mergeAll(BaseHarness, DefaultClaude, AddLive, InspectSwatchLive, Nanocode.CodeModeNative),
    ),
  ),
);

const SharedSessions = AICloudflare.DurableObjectSessions(
  SharedAgent.toLayer({
    description: "Uses Alchemy shared Code Mode (WorkerLoader) alongside a direct multimodal tool.",
  })`Use ${AI.CodeMode(Add)} for arithmetic and call ${InspectSwatch} directly to view swatches.`.pipe(
    Layer.provide(
      Layer.mergeAll(
        BaseHarness,
        DefaultClaude,
        AddLive,
        InspectSwatchLive,
        AI.CodeModeAsync.pipe(Layer.provide(AICloudflare.EvalWorkerLoader())),
      ),
    ),
  ),
);

export default class CodeModeCloudflareWorker extends Cloudflare.Worker<CodeModeCloudflareWorker>()(
  "NanocodeCodeModeApi",
  { main: import.meta.url },
  Effect.gen(function* () {
    const nativeAgent = yield* NativeAgent;
    const hybridAgent = yield* HybridAgent;
    const sharedAgent = yield* SharedAgent;
    return {
      fetch: Effect.gen(function* () {
        const url = new URL((yield* HttpServerRequest).url, "http://local");
        const id = url.searchParams.get("id") ?? "default";
        if (url.pathname === "/native") {
          const session = nativeAgent.get("native-" + id);
          const reply = yield* session.prompt(
            "Use code execution to call add({ a: 19, b: 23 }) and add({ a: 100, b: 7 }). Reply with both sums.",
            { requestId: "native-" + id },
          );
          const history = yield* session.history();
          return yield* HttpServerResponse.json({
            reply: reply.text,
            items: history.items,
          });
        }
        if (url.pathname === "/hybrid") {
          const session = hybridAgent.get("hybrid-" + id);
          const reply = yield* session.prompt(
            'Do two things: (1) use exec to call tools.add({ a: 14, b: 28 }) and tools.add({ a: 200, b: 11 }); (2) call inspect_swatch directly (not inside exec) with { "slot": "beta" }. Reply with both sums and the exact visible color of the returned swatch image.',
            { requestId: "hybrid-" + id },
          );
          const history = yield* session.history();
          const serialized = JSON.stringify(history.items);
          return yield* HttpServerResponse.json({
            reply: reply.text,
            items: history.items,
            hasPngBase64InHistory: serialized.includes("iVBORw0KGgo"),
          });
        }
        if (url.pathname === "/shared") {
          const session = sharedAgent.get("shared-" + id);
          const reply = yield* session.prompt(
            'Do two things: (1) use the codemode tool to run a script calling tools.add({ a: 17, b: 25 }) and tools.add({ a: 100, b: 23 }); (2) call inspect_swatch directly with { "slot": "alpha" }. Reply with both sums and the exact visible color of the returned swatch image.',
            { requestId: "shared-" + id },
          );
          const history = yield* session.history();
          const serialized = JSON.stringify(history.items);
          return yield* HttpServerResponse.json({
            reply: reply.text,
            items: history.items,
            hasPngBase64InHistory: serialized.includes("iVBORw0KGgo"),
          });
        }
        return HttpServerResponse.text("ok");
      }).pipe(Effect.orDie),
    };
  }).pipe(Effect.provide(Layer.mergeAll(NativeSessions, HybridSessions, SharedSessions))),
) {}
