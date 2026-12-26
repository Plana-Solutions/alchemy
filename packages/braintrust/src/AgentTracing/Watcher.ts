import { Credentials } from "@distilled.cloud/braintrust/Credentials";
import { Unowned } from "alchemy/AdoptPolicy";
import { havePropsChanged, isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import { traceCredentials, type AgentTracingProps } from "./internal/config.ts";
import * as Local from "./internal/launchd.ts";

export interface Watcher extends Resource<
  "Braintrust.AgentTracing.Watcher",
  AgentTracingProps,
  Local.Installation
> {}

/**
 * Run one macOS login agent for the selected local and T3 transcripts. Only
 * new requests are captured. Tool inputs and outputs can contain sensitive
 * data even after credential masking. Destroy stops collection and retains
 * the private bt journal. Reinstalling starts a new capture window.
 *
 * ### Trace coding agents
 * **Example:** Use a dedicated macOS Keychain entry
 * ```typescript
 * yield* AgentTracing.Watcher("Agents", {
 *   projectId: project.projectId, orgName: "Example", binary: "/usr/local/bin/bt",
 *   agents: ["codex", "claude", "antigravity"],
 *   credential: { type: "keychain", service: "braintrust", account: "traces" },
 * });
 * ```
 *
 * @resource
 * @product Coding agents
 */
export const Watcher = Resource<Watcher>("Braintrust.AgentTracing.Watcher");

export class WatcherError extends Data.TaggedError("BraintrustWatcherError")<{
  readonly operation: string;
  readonly message: string;
}> {}

const local = <A>(operation: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) =>
      new WatcherError({
        operation,
        message:
          cause instanceof Local.InstallError
            ? cause.message
            : "Local Braintrust watcher operation failed: " + operation,
      }),
  });

export const providers = () =>
  Provider.succeed(Watcher, {
    list: () =>
      local("list", async () => {
        const found = await Local.read();
        return found ? [found] : [];
      }),
    read: Effect.fn(function* ({ instanceId }) {
      const found = yield* local("read", Local.read);
      return found && found.owner !== instanceId ? Unowned(found) : found;
    }),
    diff: Effect.fn(function* ({ news, olds, output, force }) {
      if (!isResolved(news) || !output) return;
      if (force || !output.running || havePropsChanged(olds, news))
        return { action: "update" } as const;
      const version = yield* local("fingerprint", () => Local.version(news));
      return { action: version === output.version ? "noop" : "update" } as const;
    }),
    reconcile: Effect.fn(function* ({ news, instanceId, output }) {
      yield* Credentials.pipe(Effect.flatten, Effect.provide(traceCredentials(news)));
      return yield* local("install", () => Local.install(news, instanceId, output));
    }),
    delete: ({ instanceId }) => local("remove", () => Local.remove(instanceId)),
  });
