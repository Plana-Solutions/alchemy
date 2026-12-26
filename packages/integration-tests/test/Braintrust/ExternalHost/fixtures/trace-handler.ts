import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

export const handler = Effect.succeed({
  fetch: Effect.gen(function* () {
    const id = crypto.randomUUID();
    yield* Effect.void.pipe(Effect.withSpan("alchemy.worker.verify." + id));
    return HttpServerResponse.text(id);
  }),
});
