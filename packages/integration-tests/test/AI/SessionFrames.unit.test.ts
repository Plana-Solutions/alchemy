import type { SessionEvent } from "@alchemy.run/ai/Session";
import { itemEvent, sessionFrames } from "@alchemy.run/ai/SessionFrames";
import { describe, expect, test } from "@alchemy.run/test";
import * as Effect from "effect/Effect";

const result = (output = "x".repeat(64 * 1024)) => ({
  seq: 3,
  item: { type: "tool" as const, callId: "1", name: "search", isError: false, output },
});

describe("Session socket frames", { tags: ["unit"] }, () => {
  test.effect("shares a large live tool result only within its event, session and host", () =>
    Effect.sync(() => {
      let calls = 0;
      const encode = (event: SessionEvent) => {
        calls++;
        return JSON.stringify(event);
      };
      const frame = sessionFrames(encode);
      const entry = result();
      const event = itemEvent(entry);
      expect(Object.isFrozen(event)).toBe(false);
      expect(event.type === "item" && Object.isFrozen(event.item)).toBe(false);
      const expected = JSON.stringify({ type: "item", ...entry });
      expect(frame("one", event)).toBe(expected);
      entry.item.output = "changed";
      expect(frame("one", event)).toBe(expected);
      expect(calls).toBe(1);
      expect(frame("two", event)).toBe(expected);
      expect(sessionFrames(encode)("two", event)).toBe(expected);
      expect(frame("two", itemEvent(result()))).toBe(expected);
      expect(calls).toBe(4);

      const small = itemEvent(entry);
      frame("one", small);
      frame("one", small);
      expect(calls).toBe(6);
    }),
  );

  test.effect(
    "observes edits, reordered fields, getters and a replaced item after a cache hit",
    () =>
      Effect.sync(() => {
        const frame = sessionFrames((event) => JSON.stringify(event));
        const event = itemEvent(result());
        if (event.type !== "item") throw new Error("expected an item");
        const check = () => expect(frame("one", event)).toBe(JSON.stringify(event));
        check();
        check();
        Object.assign(event, { seq: 4 });
        Object.assign(event.item, { output: "y".repeat(65536), name: "updated" });
        check();
        Reflect.deleteProperty(event.item, "name");
        Object.assign(event.item, { name: "updated" });
        check();
        let calls = 0;
        Object.defineProperty(event.item, "name", { get: () => String(++calls) });
        expect(JSON.parse(frame("one", event)).item.name).toBe("1");
        expect(JSON.parse(frame("one", event)).item.name).toBe("2");
        const replacement = new Proxy(result().item, {
          getPrototypeOf() {
            throw new Error("must not inspect a replacement");
          },
        });
        Object.assign(event, { item: replacement });
        check();
        replacement.output = "changed";
        check();
      }),
  );

  test.effect("bounds encodings even if a subscriber holds every event", () =>
    Effect.sync(() => {
      let calls = 0;
      const frame = sessionFrames((event) => {
        calls++;
        return JSON.stringify(event);
      });
      const held = Array.from({ length: 4 }, () => itemEvent(result("x".repeat(600_000))));
      for (const event of held.slice(0, 3)) frame("one", event);
      for (const event of held.slice(0, 3)) frame("one", event);
      expect(calls).toBe(3);
      frame("one", held[3]);
      frame("one", held[3]);
      expect(calls).toBe(4);
      expect(frame("one", held[0])).toBe(JSON.stringify(held[0]));
      expect(calls).toBe(5);

      const oversized = itemEvent(result("x".repeat(2 * 1024 * 1024)));
      frame("one", oversized);
      frame("one", oversized);
      expect(calls).toBe(7);
    }),
  );

  test.effect("keeps nested extensions live and preserves field order", () =>
    Effect.sync(() => {
      const frame = sessionFrames((event) => JSON.stringify(event));
      const extra = { text: "first" };
      const entry = { item: { extra, ...result().item }, seq: 4 };
      const event = itemEvent(entry);
      expect(frame("one", event)).toBe(JSON.stringify({ type: "item", ...entry }));
      extra.text = "next";
      expect(frame("one", event)).toBe(JSON.stringify({ type: "item", ...entry }));
    }),
  );

  test.effect("serializes arbitrary harness events afresh, including getters and toJSON", () =>
    Effect.sync(() => {
      const frame = sessionFrames((event) => JSON.stringify(event));
      const event = { type: "item" as const, ...result() };
      expect(frame("one", event)).toBe(JSON.stringify(event));
      event.item.output += "changed";
      expect(frame("one", event)).toBe(JSON.stringify(event));
      let calls = 0;
      Object.defineProperty(event.item, "name", { get: () => String(++calls) });
      expect(JSON.parse(frame("one", event)).item.name).toBe("1");
      expect(JSON.parse(frame("one", event)).item.name).toBe("2");
      Object.assign(event, { toJSON: () => ++calls });
      expect(frame("one", event)).toBe("3");
      expect(frame("one", event)).toBe("4");
    }),
  );
});
