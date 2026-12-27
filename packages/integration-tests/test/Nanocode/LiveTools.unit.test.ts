import { describe, expect, test } from "@alchemy.run/test";
import { Progress } from "../../../nanocode/src/internal/history.ts";

describe("Live tool updates", { tags: ["unit", "provider:nanocode"] }, () => {
  test("keeps earlier snapshots and replaces only the matched object", () => {
    const progress = new Progress();
    const tool = { callId: "a", name: "read", status: "in_progress" } as const;
    const other = { ...tool, callId: "b" };
    const repeatedId = { ...tool };
    const event = {
      seq: 1,
      request_id: "one",
      created_at: 0,
      event: {
        source: "agent",
        event: { type: "tool.notification", payload: { tool: "read", call_id: "a", text: "ok" } },
      },
    };
    const tools = Object.freeze([other, tool, repeatedId, tool]);
    const updated = progress.update(event, true, { text: "", tools })!;
    expect(updated.tools[0]).toBe(other);
    expect(updated.tools[1]?.output).toBe("ok");
    expect(updated.tools[2]).toBe(repeatedId);
    expect(updated.tools[3]).toBe(updated.tools[1]);
    expect(tools[1]).toBe(tool);
    const single = progress.update(event, true, { text: "", tools: [tool] })!;
    expect(single.tools).toEqual([updated.tools[1]]);
    expect(tool).not.toHaveProperty("output");
  });
});
