import * as Braintrust from "@alchemy.run/braintrust";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import { handler } from "./trace-handler.ts";

export const projectId = Config.String("BRAINTRUST_TRACE_PROJECT_ID");
const ScopedWorker: Effect.Effect<Cloudflare.Worker, never, Cloudflare.Providers> =
  Cloudflare.Worker(
    "ScopedTraceWorker",
    { main: import.meta.url },
    handler.pipe(
      Effect.provide(
        Braintrust.Telemetry({
          projectId,
          serviceToken: Config.Redacted("BRAINTRUST_TRACE_API_KEY"),
          apiBaseUrl: Config.String("BRAINTRUST_API_URL").pipe(
            Config.withDefault(Braintrust.DEFAULT_API_BASE_URL),
          ),
        }),
      ),
    ),
  );
export default ScopedWorker;
