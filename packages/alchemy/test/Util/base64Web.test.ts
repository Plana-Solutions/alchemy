import { describe, expect, test } from "@alchemy.run/test";
import { bytesToBase64 } from "@/Util/base64.ts";

describe("portable image encoding", { tags: ["unit", "local"] }, () => {
  test(
    "preserves byte ranges and padding across btoa batches",
    () => {
      const buffer = Object.getOwnPropertyDescriptor(globalThis, "Buffer")!;
      const bytes = Uint8Array.from({ length: 8200 }, (_, i) => i * 139);
      const cases = [0, 1, 4095, 4096, 4097, 8191, 8192, 8193].map((size) => {
        const view = bytes.subarray(3, 3 + size);
        const expected = Buffer.from(view).toString("base64");
        Object.defineProperties(view, {
          toBase64: { value: undefined },
          length: { value: 1 },
          subarray: { value: undefined },
        });
        return { view, expected };
      });
      try {
        Object.defineProperty(globalThis, "Buffer", { configurable: true, value: undefined });
        for (const { view, expected } of cases) expect(bytesToBase64(view)).toBe(expected);
        const detached = cases[0]!.view;
        structuredClone(bytes.buffer, { transfer: [bytes.buffer] });
        expect(() => bytesToBase64(detached)).toThrow(TypeError);
      } finally {
        Object.defineProperty(globalThis, "Buffer", buffer);
      }
    },
    { exclusive: true },
  );
});
