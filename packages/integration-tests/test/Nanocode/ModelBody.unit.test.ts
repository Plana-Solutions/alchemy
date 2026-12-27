import * as AI from "@alchemy.run/ai";
import { WorkerEnvironment } from "@alchemy.run/cloudflare/Workers/Worker";
import { AgentSessions } from "@alchemy.run/nanocode/Cloudflare/AgentSessions";
import { makeToolService } from "@alchemy.run/nanocode/Cloudflare/ToolWorker";
import { describe, expect, test } from "@alchemy.run/test";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import * as HttpRequest from "effect/http/HttpServerRequest";
import * as HttpResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { Vision, vision, draw } from "./fixtures/Vision.ts";

class Notes extends AI.Process<Notes>()("Notes", {}) {}
class Other extends AI.Model<Other>()("other") {}

describe("Multi-model dispatch", { tags: ["unit", "provider:nanocode"] }, () => {
  test.effect("selects an Effect model without cloning the request and still validates it", () =>
    Effect.gen(function* () {
      const model = yield* Vision;
      const live = Layer.merge(Layer.succeed(Other, model), Layer.succeed(Vision, model));
      const { declaration } = AgentSessions(
        "NotesAgent",
        Notes.toLayer({ description: "Notes" })`Inspect notes with ${Vision}.`,
        { main: import.meta.url, token: Redacted.make("test"), provider: "effect", model: Other },
        live,
      );
      const service = yield* makeToolService([], { declaration }, live).pipe(
        Effect.provideService(WorkerEnvironment, {}),
      );
      let clones = 0;
      const send = (body: string, method = "POST") => {
        const request = new Request("https://tools/model", {
          method,
          body,
          headers: {
            "x-nanocode-model": JSON.stringify({
              authority: { account_id: "account", session_name: "Notes/one", session_id: "one" },
            }),
          },
        });
        request.clone = new Proxy(request.clone, {
          apply(target, receiver, args) {
            clones++;
            return Reflect.apply(target, receiver, args);
          },
        });
        return service.fetch.pipe(
          Effect.provideService(HttpRequest.HttpServerRequest, HttpRequest.fromWeb(request)),
          Effect.map((response) => HttpResponse.toWeb(response)),
        );
      };
      const valid = JSON.stringify({
        model: Vision.modelName,
        messages: [{ role: "user", content: "hello" }],
      });
      const response = yield* send(valid);
      expect(response.status).toBe(200);
      const frames = yield* Effect.promise(() => response.text());
      expect(frames).toContain('"model":"vision"');
      expect(frames).toContain("event: message_stop");
      expect(clones).toBe(0);
      expect((yield* send("{")).status).toBe(403);
      expect((yield* send('{"model":"unknown","messages":[]}')).status).toBe(403);
      expect((yield* send('{"model":"vision","messages":null}')).status).toBe(400);
      expect((yield* send(valid, "PUT")).status).toBe(404);
    }).pipe(Effect.provide([vision(draw), RuntimeContext.phantom])),
  );
});
