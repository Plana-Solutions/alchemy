import * as Braintrust from "@alchemy.run/braintrust";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";
import { handler } from "./trace-handler.ts";

export const Project = Braintrust.Project("TelemetryProject", {});

const TraceWorker: Effect.Effect<
  Cloudflare.Worker,
  never,
  Cloudflare.Providers | Braintrust.Providers
> = Cloudflare.Worker(
  "BraintrustTraceWorker",
  { main: import.meta.url },
  handler.pipe(Effect.provide(Braintrust.Telemetry({ project: Project }))),
);
export default TraceWorker;
