/**
 * Reaches the product's server program from T3 Code's desktop app, whose page
 * has an address of its own and is connected to servers by itself.
 */
import { EnvironmentRegistry, type PreparedConnection } from "@t3tools/client-runtime/connection";
import { executeConnectedEnvironmentHttpRequest } from "@t3tools/client-runtime/state/environmentHttpAuth";
import { createRuntimeCommand, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readPreparedConnection } from "../state/session";
import { IDENTITY_PATH, type Identity, type Program } from "./protocol";

/**
 * T3's own credentials for a request that asks a server who is asking. The
 * product's gateway makes that request for each one it gets, with these.
 */
const sessionCredentials = createRuntimeCommand(connectionAtomRuntime, {
  label: "alchemy:session-credentials",
  execute: (environmentId: EnvironmentId) =>
    Effect.flatMap(EnvironmentRegistry.EnvironmentRegistry, (registry) =>
      registry.run(
        environmentId,
        executeConnectedEnvironmentHttpRequest({
          group: "auth",
          method: "GET",
          url: (urls) => urls.session(),
          timeoutMs: 10_000,
          request: ({ headers }) => Effect.succeed(headers),
        }),
      ),
    ),
});

const WAIT_MS = 15_000;
const identities = new WeakMap<PreparedConnection, Promise<string | null>>();

// Share in-flight reads. Cache only a well-formed identity, never a proxy error.
// Bound each attempt so a stalled environment cannot consume the entire search.
const identityOf = (connection: PreparedConnection, remaining: number) => {
  const known = identities.get(connection);
  if (known) return known;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(remaining, 1500));
  const answer = fetch(new URL(IDENTITY_PATH, connection.httpBaseUrl), {
    signal: controller.signal,
    cache: "no-store",
  })
    .then(async (response) => {
      if (!response.ok) {
        await response.body?.cancel();
        return null;
      }
      const identity = (await response.json()) as Identity;
      return typeof identity?.name === "string" ? identity.name : null;
    })
    .catch(() => null)
    .then((name) => {
      clearTimeout(timer);
      if (name === null) identities.delete(connection);
      return name;
    });
  identities.set(connection, answer);
  return answer;
};

/** A caller may join a shared probe with less time left than its creator. */
export const findProgram = async (
  name: string,
  connected: () => ReadonlyArray<EnvironmentId>,
): Promise<Program | null> => {
  const deadline = Date.now() + WAIT_MS;
  const remaining = () => Math.max(0, deadline - Date.now());
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), WAIT_MS);
  });
  try {
    while (remaining() > 0) {
      for (const environmentId of connected()) {
        if (!remaining()) return null;
        const connection = readPreparedConnection(environmentId);
        if (!connection) continue;
        const identity = await Promise.race([identityOf(connection, remaining()), expired]);
        if (identity !== name || !remaining()) continue;
        const result = await Promise.race([
          runAtomCommand(appAtomRegistry, sessionCredentials, environmentId, {
            reportFailure: false,
          }),
          expired,
        ]);
        if (result?._tag === "Success") {
          return {
            origin: new URL(connection.httpBaseUrl).origin,
            headers: result.value as Readonly<Record<string, string>>,
          };
        }
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(250, remaining())));
    }
    return null;
  } finally {
    clearTimeout(timer);
  }
};
