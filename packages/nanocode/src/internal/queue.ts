import type { QueuedMessage } from "@alchemy.run/ai/Session";
import * as Effect from "effect/Effect";
import type { AgentRuntime, Contracts } from "nanocode-ts";
import { failure } from "../Runtime.ts";

type Reader = Pick<AgentRuntime.AgentRuntime, "pending">;

// Writes run under the session lock. The last listener may synchronously
// check dirty to release a provisional queue without waiting for the writer.
export const queueSnapshot = (
  name: string,
  publish: (turns: Contracts.TurnView[]) => void,
  recordWithdrawal?: (id: string) => void,
) => {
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
    // Retry only the idempotent inbox delete, while the session lock still
    // excludes another send with this ID. Keep the first error either way.
    clearWithdrawal: (id: string, clear: (id: string) => Promise<unknown>) => {
      const remove = Effect.tryPromise({ try: () => clear(id), catch: failure });
      return remove.pipe(
        Effect.tapError(() =>
          Effect.catch(remove, () => Effect.sync(() => recordWithdrawal?.(id))),
        ),
      );
    },
    retryWithdrawals: (
      runtime: Pick<AgentRuntime.AgentRuntime, "turn">,
      ids: ReadonlySet<string>,
      clear: (id: string) => Promise<unknown>,
    ) =>
      Effect.forEach(
        ids,
        (id) =>
          Effect.tryPromise({
            try: async () => {
              const turn = await runtime.turn(name, id);
              if (
                turn?.report.request_id === id &&
                turn.report.status === "cancelled" &&
                turn.last_seq != null
              )
                await clear(id);
            },
            catch: failure,
          }).pipe(Effect.ignore),
        { discard: true },
      ),
    // A rejected withdrawal may have committed. Without cleanup a fresh
    // runtime can replay it from the inbox, even if nobody was listening.
    recover: (
      runtime: Pick<AgentRuntime.AgentRuntime, "turn">,
      id: string,
      remember: (change: Contracts.TurnView | string) => void,
      clearCancelled?: (id: string) => Promise<unknown>,
    ) =>
      Effect.gen(function* () {
        const turn = yield* Effect.tryPromise({
          try: () => runtime.turn(name, id),
          catch: failure,
        });
        if (turn?.report.request_id !== id) return;
        const cancelled = turn.report.status === "cancelled";
        remember(cancelled ? id : turn);
        if (cancelled && turn.last_seq != null && clearCancelled)
          yield* snapshot.clearWithdrawal(id, clearCancelled);
        // A lookup or cleanup error must not replace the original write error.
      }).pipe(Effect.ignore),
    flush: (runtime: Reader) => (snapshot.dirty ? snapshot.refresh(runtime) : Effect.void),
  };
  return snapshot;
};
