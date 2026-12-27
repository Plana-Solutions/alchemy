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
      expect(Object.isFrozen(event)).toBe(true);
      expect(event.type === "item" && Object.isFrozen(event.item)).toBe(true);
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
