import * as Effect from "effect/Effect";
import type { AgentRuntime, Contracts } from "nanocode-ts";
import { failure } from "../Runtime.ts";

type Reader = Pick<AgentRuntime.AgentRuntime, "pending">;

// Accessed only under the session lock. A failed read leaves the next status
// or subscription responsible for retrying the SDK snapshot.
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
    flush: (runtime: Reader) => (snapshot.dirty ? snapshot.refresh(runtime) : Effect.void),
  };
  return snapshot;
};
