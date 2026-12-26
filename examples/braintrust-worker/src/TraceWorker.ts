import * as Braintrust from "@alchemy.run/braintrust";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

const telemetry = Braintrust.Telemetry({
  projectId: Config.String("BRAINTRUST_PROJECT_ID"),
  serviceToken: Config.Redacted("BRAINTRUST_TRACE_API_KEY"),
  apiBaseUrl: Config.String("BRAINTRUST_API_URL").pipe(
    Config.withDefault(Braintrust.DEFAULT_API_BASE_URL),
  ),
});

const TraceWorker: Effect.Effect<Cloudflare.Worker, never, Cloudflare.Providers> =
  Cloudflare.Worker(
    "TraceWorker",
    { main: import.meta.url },
    Effect.succeed({
      fetch: Effect.gen(function* () {
        const requestId = crypto.randomUUID();
        yield* Effect.annotateCurrentSpan("request.id", requestId);
        return HttpServerResponse.text(requestId);
      }).pipe(Effect.withSpan("support.request")),
    }).pipe(Effect.provide(telemetry)),
  );
export default TraceWorker;
