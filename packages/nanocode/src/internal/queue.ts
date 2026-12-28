import type { QueuedMessage } from "@alchemy.run/ai/Session";
import * as Effect from "effect/Effect";
import type { AgentRuntime, Contracts } from "nanocode-ts";
import { failure } from "../Runtime.ts";

type Reader = Pick<AgentRuntime.AgentRuntime, "pending">;

// Writes run under the session lock. The last listener may synchronously
// check dirty to release a provisional queue without waiting for the writer.
export const queueSnapshot = (name: string, publish: (turns: Contracts.TurnView[]) => void) => {
  // Only provisional additions need ordering metadata. Keep it off public
  // messages and do not retain withdrawn or superseded rows.
  let sequence: WeakMap<QueuedMessage, number> | undefined;
  const snapshot = {
    dirty: false,
    refresh: (runtime: Reader) =>
      Effect.tryPromise({ try: () => runtime.pending(name), catch: failure }).pipe(
        Effect.map((turns) => {
          publish(turns);
          snapshot.dirty = false;
        }),
      ),
    reconcile: (
      queue: readonly QueuedMessage[],
      change: Contracts.TurnView | string,
      active?: string,
    ): readonly QueuedMessage[] => {
      if (typeof change === "string") return queue.filter((q) => q.id !== change);
      const id = change.report.request_id;
      if (change.last_seq != null) return queue.filter((q) => q.id !== id);
      const text = (change.metadata as { text?: unknown } | null)?.text;
      if (
        change.report.status !== "queued" ||
        typeof text !== "string" ||
        id === active ||
        queue.some((q) => q.id === id)
      )
        return queue;
      // A retry can confirm an earlier submit after later ones. Leave the
      // last full SDK snapshot in place and order only subsequent additions.
      const row: QueuedMessage = { id, text, delivery: "queue" };
      const order = (sequence ??= new WeakMap<QueuedMessage, number>());
      order.set(row, change.first_seq);
      const index = queue.findLastIndex((q) => (order.get(q) ?? -1) <= change.first_seq);
      return queue.toSpliced(index + 1, 0, row);
    },
    // A rejected call may have committed. Check just that turn before the
    // next write. A failed lookup must not replace the original write error.
    recover: (
      runtime: Pick<AgentRuntime.AgentRuntime, "turn">,
      id: string,
      remember: (change: Contracts.TurnView | string) => void,
    ) =>
      Effect.tryPromise({ try: () => runtime.turn(name, id), catch: failure }).pipe(
        Effect.match({
          onFailure: () => undefined,
          onSuccess: (turn) => {
            if (turn?.report.request_id === id)
              remember(turn.report.status === "cancelled" ? id : turn);
          },
        }),
      ),
    flush: (runtime: Reader) => (snapshot.dirty ? snapshot.refresh(runtime) : Effect.void),
  };
  return snapshot;
};
