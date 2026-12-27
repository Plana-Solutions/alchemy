import { describe, expect, test } from "@alchemy.run/test";
import { bytesToBase64 } from "@/Util/base64.ts";

describe("bytesToBase64", { tags: ["unit", "local"] }, () => {
  test("encodes only the visible bytes without iterating them when Buffer is available", () => {
    const bytes = Uint8Array.of(42, 251, 255, 0, 42);
    for (const [length, expected] of ["", "+w==", "+/8=", "+/8A"].entries()) {
      const view = bytes.subarray(1, 1 + length);
      Object.defineProperties(view, {
        toBase64: { value: undefined },
        [Symbol.iterator]: { value: undefined },
      });
      expect(bytesToBase64(view)).toBe(expected);
    }
  });
});
