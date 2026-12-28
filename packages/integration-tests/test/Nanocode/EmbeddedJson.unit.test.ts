import { describe, expect, test } from "@alchemy.run/test";
import * as Effect from "effect/Effect";
import { decodeMessages } from "../../../nanocode/src/internal/effectModel.ts";

describe("Embedded model requests", { tags: ["unit", "provider:nanocode"] }, () => {
  test.effect("decodes SDK view boundaries and streamed UTF-8 like Fetch", () =>
    Effect.promise(async () => {
      const expected = { model: "test", messages: [{ role: "user", content: "こんにちは 🌿" }] };
      const json = JSON.stringify(expected);
      const encode = (text: string) => new TextEncoder().encode(text);
      const view = encode("!" + json + "!").subarray(1, -1);
      const result = decodeMessages(view);
      view.fill(0);
      expect(await result).toEqual(expected);
      const bom = encode("\uFEFF" + json);
      expect(await decodeMessages(bom)).toEqual(expected);
      expect(await decodeMessages(new Response(bom).body!)).toEqual(expected);
      const invalid = encode('{"model":');
      const message = (error: unknown) => String(error);
      expect(await decodeMessages(invalid).catch(message)).toEqual(
        await new Response(invalid).json().catch(message),
      );
    }),
  );
});
