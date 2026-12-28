import { test, expect, describe } from "@alchemy.run/test";
import * as Effect from "effect/Effect";
import { queueSnapshot } from "../../../nanocode/src/internal/queue.ts";

describe("Nanocode queue snapshots", { tags: ["unit", "provider:nanocode"] }, () => {
  test.effect("a failed queue read stays dirty until the SDK snapshot is published", () =>
    Effect.gen(function* () {
      let reads = 0;
      let published = 0;
      const snapshot = queueSnapshot("queue", () => published++);
      const runtime = {
        pending: async () => {
          if (++reads <= 2) throw new Error("pending unavailable");
          return [];
        },
      };
      snapshot.dirty = true;
      expect((yield* Effect.flip(snapshot.flush(runtime))).message).toContain(
        "pending unavailable",
      );
      expect((yield* Effect.flip(snapshot.refresh(runtime))).message).toContain(
        "pending unavailable",
      );
      expect(published).toBe(0);
      yield* snapshot.flush(runtime);
      yield* snapshot.flush(runtime);
      expect(reads).toBe(3);
      expect(published).toBe(1);
    }),
  );
  test.effect("a lost write response can update a provisional queue without publishing it", () =>
    Effect.gen(function* () {
      const confirmed: string[] = [];
      let published = 0;
      const snapshot = queueSnapshot("queue", () => published++);
      snapshot.dirty = true;
      const runtime = {
        turn: async (name: string, id: string) => {
          expect(name).toBe("queue");
          if (id === "offline") throw new Error("lookup failed");
          if (id === "missing") return null;
          return {
            report: { request_id: id, status: id === "one" ? "queued" : "cancelled" },
            metadata: { text: id },
            first_seq: 1,
            last_seq: null,
            cancel_requested: false,
          };
        },
      };
      for (const id of ["one", "two", "offline", "missing"]) {
        const failed = Effect.fail("lost response").pipe(
          Effect.tapError(() =>
            snapshot.recover(runtime, id, (change) => {
              confirmed.push(
                typeof change === "string" ? "-" + change : "+" + change.report.request_id,
              );
            }),
          ),
        );
        expect(yield* Effect.flip(failed)).toBe("lost response");
      }
      expect(confirmed).toEqual(["+one", "-two"]);
      expect(published).toBe(0);
      expect(snapshot.dirty).toBe(true);
      yield* snapshot.flush({ pending: async () => [] });
      expect(published).toBe(1);
      expect(snapshot.dirty).toBe(false);
    }),
  );
  test.effect("replayed turns reconcile a provisional queue in SDK order", () =>
    Effect.gen(function* () {
      const snapshot = queueSnapshot("queue", () => {});
      const queued = (id: string, first: number) => ({
        report: { request_id: id, status: "queued" },
        metadata: { text: id },
        first_seq: first,
        last_seq: null,
        cancel_requested: false,
      });
      const prior = [{ id: "a", text: "a", delivery: "queue" as const }];
      const later = snapshot.reconcile(prior, queued("d", 4));
      const replay = snapshot.reconcile(later, queued("c", 3));
      const ordered = snapshot.reconcile(replay, queued("b", 2));
      expect(snapshot.reconcile(ordered, queued("b", 2))).toBe(ordered);
      expect(snapshot.reconcile(ordered, queued("active", 1), "active")).toBe(ordered);
      const remaining = snapshot.reconcile(ordered, {
        ...queued("c", 3),
        report: { request_id: "c", status: "cancelled" },
        last_seq: 5,
      });
      expect(remaining.map((q) => q.id)).toEqual(["a", "b", "d"]);
      expect(ordered.map((q) => q.id)).toEqual(["a", "b", "c", "d"]);
      expect(later.map((q) => q.id)).toEqual(["a", "d"]);
      expect(prior).toEqual([{ id: "a", text: "a", delivery: "queue" }]);
    }),
  );
  test.effect("only confirmed terminal cancellations clear the inbox after a lost response", () =>
    Effect.gen(function* () {
      const cleared: string[] = [];
      const snapshot = queueSnapshot("queue", () => {});
      const runtime = {
        turn: async (_name: string, id: string) => {
          if (id === "offline") throw new Error("lookup failed");
          if (id === "missing") return null;
          return {
            report: {
              request_id: id === "mismatch" ? "another" : id,
              status: id === "queued" || id === "completed" ? id : "cancelled",
            },
            metadata: { text: id },
            first_seq: 1,
            last_seq: id === "queued" || id === "unfinished" ? null : 2,
            cancel_requested: id === "queued",
          };
        },
      };
      for (const id of [
        "offline",
        "missing",
        "mismatch",
        "queued",
        "completed",
        "unfinished",
        "take",
        "cleanup",
      ]) {
        const failed = Effect.fail("lost cancellation").pipe(
          Effect.tapError(() =>
            snapshot.recover(
              runtime,
              id,
              () => {},
              async (key) => {
                cleared.push(key);
                if (key === "cleanup") throw new Error("cleanup failed");
              },
            ),
          ),
        );
        expect(yield* Effect.flip(failed)).toBe("lost cancellation");
      }
      expect(cleared).toEqual(["take", "cleanup", "cleanup"]);
    }),
  );
  test.effect("a confirmed withdrawal retries just the delete and preserves its first error", () =>
    Effect.gen(function* () {
      const failed: string[] = [];
      const snapshot = queueSnapshot(
        "queue",
        () => {},
        (id) => failed.push(id),
      );
      for (const persistent of [false, true]) {
        const attempts: string[] = [];
        const cleanup = snapshot.clearWithdrawal("take", async (id) => {
          attempts.push(id);
          if (attempts.length === 1) throw new Error("first cleanup failed");
          if (persistent) throw new Error("second cleanup failed");
        });
        expect((yield* Effect.flip(cleanup)).message).toBe("first cleanup failed");
        expect(attempts).toEqual(["take", "take"]);
        expect(failed).toEqual(persistent ? ["take"] : []);
      }
    }),
  );
  test.effect("only still-confirmed withdrawals get a final cleanup before release", () =>
    Effect.gen(function* () {
      const snapshot = queueSnapshot("queue", () => {});
      const cleared: string[] = [];
      const runtime = {
        turn: async (_name: string, id: string) => {
          if (id === "offline") throw new Error("lookup failed");
          if (id === "missing") return null;
          return {
            report: {
              request_id: id === "mismatch" ? "another" : id,
              status: id === "reused" ? "queued" : "cancelled",
            },
            metadata: { text: id },
            first_seq: 1,
            last_seq: id === "reused" || id === "unfinished" ? null : 2,
            cancel_requested: false,
          };
        },
      };
      yield* snapshot.retryWithdrawals(
        runtime,
        new Set(["offline", "missing", "mismatch", "reused", "unfinished", "fails", "take"]),
        async (id) => {
          cleared.push(id);
          if (id === "fails") throw new Error("cleanup failed");
        },
      );
      expect(cleared).toEqual(["fails", "take"]);
    }),
  );
});
