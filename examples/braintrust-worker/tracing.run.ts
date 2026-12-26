import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import TraceWorker from "./src/TraceWorker.ts";

export default Alchemy.Stack(
  "BraintrustTraceExample",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const worker = yield* TraceWorker;
    return { url: worker.url.as<string>() };
  }),
);
