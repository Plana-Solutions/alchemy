import { describe, expect, test } from "@alchemy.run/test";
import * as Effect from "effect/Effect";
import { routed } from "../../../nanocode/src/internal/endpoints.ts";

describe("Identity request bytes", { tags: ["unit", "provider:nanocode"] }, () => {
  test.effect("isolates each binding from the caller and neighboring bytes", () =>
    Effect.gen(function* () {
      const expected = new Uint8Array([0, 127, 128, 255]);
      const request = (body: BodyInit) =>
        routed("codex", "azure", {
          url: new URL("https://api.openai.com/v1/responses"),
          headers: new Headers({ "content-length": "4" }),
          body,
        });
      for (const source of [
        new Uint8Array([8, ...expected, 9]).subarray(1, 5),
        expected.slice().buffer,
      ]) {
        const first = yield* Effect.promise(() => request(source));
        const second = yield* Effect.promise(() => request(source));
        first!.body.fill(3);
        if (source instanceof Uint8Array) source.fill(1);
        else new Uint8Array(source).fill(1);
        expect(second?.body).toEqual(expected);
        expect(second?.body.buffer.byteLength).toBe(4);
        expect(second?.headers).toEqual({});
      }
      const stream = new Response(expected).body!;
      expect((yield* Effect.promise(() => request(stream)))?.body).toEqual(expected);
    }),
  );
});
