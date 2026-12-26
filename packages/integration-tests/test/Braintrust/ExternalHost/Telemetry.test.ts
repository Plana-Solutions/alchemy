import * as Braintrust from "@alchemy.run/braintrust";
import * as Cloudflare from "@alchemy.run/cloudflare";
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as logs from "@distilled.cloud/braintrust/logs";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import ScopedWorker, { projectId as existingProjectId } from "./fixtures/telemetry-scoped.ts";
import TraceWorker, { Project } from "./fixtures/telemetry.ts";

const { test } = Test.make({
  providers: Layer.mergeAll(Cloudflare.providers(), Braintrust.providers()),
});
const options = {
  tags: ["provider:braintrust", "provider:cloudflare", "provider:cloudflare:worker", "live"],
  timeout: 120000,
};
const verify = Effect.fn(function* ({ url, projectId }: { url: string; projectId: string }) {
  const id = yield* HttpClient.get(url).pipe(
    Effect.flatMap((r) => r.text),
    Effect.filterOrFail(
      (s) => /^[0-9a-f-]{36}$/.test(s),
      () => new Error("Worker not ready"),
    ),
    Effect.retry({ times: 6, schedule: Schedule.spaced("3 seconds") }),
  );
  const event = yield* logs.fetchProjectLogEvents({ project_id: projectId, limit: 20 }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Braintrust.BraintrustAuth,
        Braintrust.fromAuthProvider(),
        FetchHttpClient.layer,
      ),
    ),
    Effect.map((page) =>
      page.events.find((row) => row.span_attributes?.name === "alchemy.worker.verify." + id),
    ),
    Effect.repeat({
      until: (row) => row !== undefined,
      times: 8,
      schedule: Schedule.spaced("3 seconds"),
    }),
  );
  expect(event?.root_span_id).toBeTruthy();
  expect(event?.span_parents?.length).toBe(1);
});

test.provider(
  "trace a Cloudflare request with a managed account",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const deployed = yield* stack.deploy(
        Effect.gen(function* () {
          const worker = yield* TraceWorker;
          return { url: worker.url.as<string>(), projectId: (yield* Project).projectId };
        }),
      );
      yield* verify(deployed);
      yield* stack.destroy();
    }),
  options,
);

// The deployer's read credential stays outside the Worker.
test.provider.skipIf(!process.env.BRAINTRUST_TRACE_PROJECT_ID)(
  "trace a Cloudflare request with an existing project writer",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const deployed = yield* stack.deploy(
        Effect.gen(function* () {
          const worker = yield* ScopedWorker;
          return { url: worker.url.as<string>() };
        }),
      );
      yield* verify({ url: deployed.url, projectId: yield* existingProjectId });
      yield* stack.destroy();
    }),
  options,
);
