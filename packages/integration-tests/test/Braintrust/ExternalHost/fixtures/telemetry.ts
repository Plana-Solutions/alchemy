import * as Braintrust from "@alchemy.run/braintrust";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";

export const Project = Braintrust.Project("TelemetryProject", {});

const TraceWorker: Effect.Effect<Cloudflare.Worker, never, Cloudflare.Providers> =
  Cloudflare.Worker(
    "BraintrustTraceWorker",
    { main: import.meta.url },
    Effect.gen(function* () {
      return {
        fetch: Effect.gen(function* () {
          const id = crypto.randomUUID();
          yield* Effect.void.pipe(Effect.withSpan("alchemy.worker.verify." + id));
          return HttpServerResponse.text(id);
        }),
      };
    }).pipe(
      Effect.provide(
        Layer.unwrap(Effect.map(Project, (project) => Braintrust.Telemetry({ project }))),
      ),
    ),
  );
export default TraceWorker;
