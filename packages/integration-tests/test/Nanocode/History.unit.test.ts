import { describe, expect, test } from "@alchemy.run/test";
import { SplitLog } from "../../../nanocode/src/internal/splitLog.ts";

describe("Nanocode live tool output", { tags: ["unit", "provider:nanocode"] }, () => {
  test("keeps the last 4096 UTF-16 units live and the full result in history", () => {
    const log = new SplitLog();
    const send = (type: string, payload: unknown) =>
      log.accept({
        seq: log.cursor + 1,
        request_id: "turn",
        created_at: 0,
        event: { source: "agent", event: { type, payload } },
      });
    const notify = (text: string) => {
      send("tool.notification", { call_id: "t", text });
      return log.state().live?.tools[0]?.output;
    };

    send("run.started", {});
    expect(notify("first")).toBe("first");
    expect(notify(" second")).toBe("first second");
    const almostFull = "b".repeat(4095);
    expect(notify(almostFull)).toBe("d" + almostFull);
    expect(notify("!" + almostFull)).toBe("!" + almostFull);
    const large = "x".repeat(65_536) + "😀" + "a".repeat(4094) + "\ud800";
    const tail = "\ude00" + "a".repeat(4094) + "\ud800";
    expect(notify(large)).toBe(tail);
    expect(notify("!")).toBe(tail.slice(1) + "!");

    const updates = send("tool.result", {
      call_id: "t",
      tool: "read",
      status: "completed",
      result: { output: large },
    });
    expect(updates[0]).toMatchObject({ type: "item", item: { output: large } });
    expect(log.state().live?.tools[0]).toMatchObject({ status: "completed", output: tail });
  });
});
