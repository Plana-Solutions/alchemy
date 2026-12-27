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

  test("uses the actual view bounds even when its byte properties are shadowed", () => {
    const view = Uint8Array.of(42, 251, 255, 42).subarray(1, 3);
    Object.defineProperties(view, {
      toBase64: { value: undefined },
      byteOffset: { value: 0 },
      byteLength: { value: 4 },
    });
    expect(bytesToBase64(view)).toBe("+/8=");
  });

  test("rejects a detached view instead of encoding an empty string", () => {
    const view = Uint8Array.of(42);
    Object.defineProperty(view, "toBase64", { value: undefined });
    structuredClone(view.buffer, { transfer: [view.buffer] });
    expect(() => bytesToBase64(view)).toThrow(TypeError);
  });

  test(
    "preserves padding and view bounds with partial or missing runtime encoders",
    () => {
      const buffer = Object.getOwnPropertyDescriptor(globalThis, "Buffer")!;
      const btoa = Object.getOwnPropertyDescriptor(globalThis, "btoa")!;
      const real = globalThis.Buffer;
      const bytes = Uint8Array.of(42, 251, 255, 0, 254, 42);
      const check = () => {
        for (const [length, expected] of ["", "+w==", "+/8=", "+/8A", "+/8A/g=="].entries()) {
          const view = bytes.subarray(1, 1 + length);
          Object.defineProperty(view, "toBase64", { value: undefined });
          expect(bytesToBase64(view)).toBe(expected);
        }
      };
      try {
        for (const value of [
          { from: (buffer: ArrayBuffer) => real.from(buffer) },
          {
            from: (buffer: ArrayBuffer, offset: number, length: number) =>
              new Uint8Array(buffer, offset, length),
          },
          Uint8Array, // Uint8Array.from rejects the ArrayBuffer overload.
          undefined,
        ]) {
          Object.defineProperty(globalThis, "Buffer", { configurable: true, value });
          check();
        }
        Object.defineProperty(globalThis, "btoa", { configurable: true, value: undefined });
        check();
      } finally {
        Object.defineProperty(globalThis, "Buffer", buffer);
        Object.defineProperty(globalThis, "btoa", btoa);
      }
    },
    { exclusive: true },
  );
});
