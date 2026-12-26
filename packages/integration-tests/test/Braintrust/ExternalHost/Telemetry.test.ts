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
import TraceWorker, { Project } from "./fixtures/telemetry.ts";

const { test } = Test.make({
  providers: Layer.mergeAll(Cloudflare.providers(), Braintrust.providers()),
});
test.provider(
  "trace a Cloudflare request",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { url, projectId } = yield* stack.deploy(
        Effect.gen(function* () {
          const w = yield* TraceWorker;
          return { url: w.url.as<string>(), projectId: (yield* Project).projectId };
        }),
      );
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
      yield* stack.destroy();
    }),
  {
    tags: ["provider:braintrust", "provider:cloudflare", "provider:cloudflare:worker", "live"],
    timeout: 120000,
  },
);
