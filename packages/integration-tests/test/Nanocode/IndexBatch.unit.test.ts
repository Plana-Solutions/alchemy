import { Database } from "bun:sqlite";
import { describe, expect, test } from "@alchemy.run/test";
import { index } from "../../../nanocode/src/internal/splitIndex.ts";

describe("Split index", { tags: ["unit", "provider:nanocode"] }, () => {
  test("batches small rows, isolates large items and rolls back a failed batch", () => {
    using db = new Database(":memory:");
    const sizes: number[] = [];
    let fail = true;
    const storage = {
      transactionSync: (run: () => unknown) => db.transaction(run)(),
      sql: {
        exec(query: string, ...args: (string | number)[]) {
          if (query.startsWith("INSERT INTO alchemy_transcript")) {
            sizes.push(args.length / 2);
            if (fail && sizes.length === 2) throw new Error("failed insert");
          }
          const rows = db.query(query).all(...args);
          return { toArray: () => rows };
        },
      },
    } as unknown as Parameters<typeof index>[0];
    const { head } = index(storage);
    const events = Array.from({ length: 36 }, (_, i) => ({
      seq: i + 1,
      request_id: "r",
      created_at: i,
      event: {
        source: "agent",
        event: {
          type: "assistant.message",
          payload: { text: i === 18 ? "x".repeat(70000) : String(i) },
        },
      },
    }));
    expect(() => index(storage, { head, events })).toThrow("failed insert");
    expect(index(storage).head).toEqual(head);
    sizes.length = 0;
    fail = false;
    const page = index(storage, { head, events, history: {} });
    expect(sizes).toEqual([16, 2, 1, 16, 1]);
    expect(page.snapshot?.entries.map((row) => row.seq)).toEqual(events.map((e) => e.seq));
    expect(index(storage, { head, events, history: {} })).toEqual(page);
    expect(sizes).toHaveLength(5);
  });
});
