import { describe, expect, test } from "@alchemy.run/test";
import { SplitLog } from "../../../nanocode/src/internal/splitLog.ts";

describe("SplitLog", { tags: ["unit", "provider:nanocode"] }, () => {
  test("snapshot replay keeps every transition without projecting intermediate status or drafts", () => {
    const snapshot = new SplitLog();
    snapshot.itemsOnly = true;
    const live = new SplitLog();
    snapshot.status = snapshot.draft = () => {
      throw new Error("Unexpected snapshot projection");
    };
    const events = [
      ["a", "input.accepted", { kind: "queue", input: "first" }],
      ["b", "input.accepted", { kind: "queue", input: "second" }],
      ["a", "run.started", {}],
      ["a", "tool.call", { call_id: "t", tool: "read", arguments: {} }],
      ["a", "run.failed", { error: "offline" }],
      ["b", "run.started", {}],
    ] as const;
    for (const [i, [request_id, type, payload]] of events.entries()) {
      const event = {
        seq: i + 1,
        request_id,
        created_at: 0,
        event: { source: "agent", event: { type, payload } },
      };
      expect(snapshot.accept(event)).toEqual(
        live.accept(event).filter((update) => update.type === "item"),
      );
      expect(snapshot.checkpoint()).toEqual(live.checkpoint());
    }
  });
});
