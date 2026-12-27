/**
 * Reaches the product's server program from T3 Code's desktop app, whose page
 * has an address of its own and is connected to servers by itself.
 */
import { EnvironmentRegistry, type PreparedConnection } from "@t3tools/client-runtime/connection";
import { executeConnectedEnvironmentHttpRequest } from "@t3tools/client-runtime/state/environmentHttpAuth";
import { createRuntimeCommand, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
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

// A null entry lets the next discovery pass retry a dropped request once.
const answers = new WeakMap<PreparedConnection, Promise<boolean> | null>();
/** Cache every response, including another T3 Code's own page. */
const isProduct = (connection: PreparedConnection, name: string, retry: boolean) => {
  const known = answers.get(connection);
  if (known) return known;
  if (known === null && !retry) return false;
  const answer = fetch(new URL(IDENTITY_PATH, connection.httpBaseUrl))
    .then(
      (response) => response.json() as Promise<Identity>,
      () => {
        if (known === undefined) answers.set(connection, null);
        return null;
      },
    )
    .then((identity) => identity?.name === name)
    .catch(() => false);
  answers.set(connection, answer);
  return answer;
};

const WAIT_MS = 15_000;

/** Waits a while, because the page starts before its connections do. */
export const findProgram = async (
  name: string,
  connected: () => ReadonlyArray<EnvironmentId>,
): Promise<Program | null> => {
  let retry = false;
  for (const deadline = Date.now() + WAIT_MS; Date.now() < deadline;) {
    for (const environmentId of connected()) {
      const connection = readPreparedConnection(environmentId);
      if (!connection || !(await isProduct(connection, name, retry))) continue;
      const result = await runAtomCommand(appAtomRegistry, sessionCredentials, environmentId, {
        reportFailure: false,
      });
      if (result._tag === "Success") {
        return {
          origin: new URL(connection.httpBaseUrl).origin,
          headers: result.value as Readonly<Record<string, string>>,
        };
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
    retry = true;
  }
  return null;
};
