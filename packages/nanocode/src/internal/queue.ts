import * as Effect from "effect/Effect";
import type { AgentRuntime, Contracts } from "nanocode-ts";
import { failure } from "../Runtime.ts";

type Reader = Pick<AgentRuntime.AgentRuntime, "pending">;

// Writes run under the session lock. The last listener may synchronously
// check dirty to release a provisional queue without waiting for the writer.
export const queueSnapshot = (name: string, publish: (turns: Contracts.TurnView[]) => void) => {
  const snapshot = {
    dirty: false,
    refresh: (runtime: Reader) =>
      Effect.tryPromise({ try: () => runtime.pending(name), catch: failure }).pipe(
        Effect.map((turns) => {
          publish(turns);
          snapshot.dirty = false;
        }),
      ),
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
