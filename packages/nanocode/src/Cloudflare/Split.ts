import { DurableObject } from "@alchemy.run/cloudflare/Workers/DurableObject";
import {
  Worker,
  type WorkerBindingProps,
  type WorkerProps,
} from "@alchemy.run/cloudflare/Workers/Worker";
import { WorkerEntrypoint } from "@alchemy.run/cloudflare/Workers/WorkerEntrypoint";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { ConfigurationError } from "../ConfigurationError.ts";

export interface SplitProps extends Pick<
  WorkerProps<WorkerBindingProps>,
  | "access"
  | "build"
  | "compatibility"
  | "domain"
  | "env"
  | "limits"
  | "observability"
  | "workersDev"
> {
  /** Native Worker module exporting the default fetch handler and SessionRunner. */
  main: string;
  /** Private service that rechecks grants for active sessions. */
  authority?: Worker;
  /**
   * Bind Nanocode's SQLite `PlanVault` Durable Object on the objects Worker and
   * expose it to the runner as `PLANS` (sealed with `secret`, >= 32 characters).
   */
  plans?: { readonly secret: Redacted.Redacted<string> };
}

/**
 * Deploy Nanocode's HTTP and WebSocket API on two Workers. The runner owns
 * model credentials and WebAssembly. A private Worker hosts the SQLite
 * Durable Objects and calls the runner over RPC for alarms and socket turns.
 *
 * The runner is private by default. Supply a domain or enable workersDev to
 * accept external requests. Use the SDK’s Split.create with hands set to "attached"
 * in the runner. Configure authentication and model egress there. The SESSIONS
 * binding is reserved.
 *
 * @example
 * ```ts
 * const { runner } = yield* Split("Agent", {
 *   main: "./src/runner.ts",
 *   env: { EGRESS: gateway },
 * });
 * ```
 */
export const Split = (id: string, { authority, plans, ...props }: SplitProps) =>
  Effect.gen(function* () {
    if (plans && Redacted.value(plans.secret).length < 32) {
      return yield* Effect.die(
        new ConfigurationError({
          message: "Nanocode plans.secret must be at least 32 characters",
        }),
      );
    }
    const objects = yield* Worker(`${id}Objects`, {
      main: import.meta.resolve("@alchemy.run/nanocode/Cloudflare/SessionObjects"),
      workersDev: false,
      compatibility: props.compatibility,
      env: {
        ...(authority ? { AUTH: authority } : {}),
        ...(plans ? { PlanVault: DurableObject("PlanVault"), PLAN_SECRET: plans.secret } : {}),
        AgentSession: DurableObject("AgentSession"),
        RUNNER: WorkerEntrypoint(yield* Worker.ref(id), "SessionRunner"),
      },
    });
    const runner = yield* Worker(id, {
      ...props,
      workersDev: props.workersDev ?? false,
      env: {
        ...props.env,
        SESSIONS: DurableObject("AgentSession", { scriptName: objects.workerName }),
        ...(plans
          ? {
              PLANS: DurableObject("PlanVault", { scriptName: objects.workerName }),
              PLAN_SECRET: plans.secret,
            }
          : {}),
      },
    });
    return { runner, objects };
  });
