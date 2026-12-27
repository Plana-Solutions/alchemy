import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "@alchemy.run/test";
import { nodeLoaderArgs } from "alchemy/Util/Node";

test(
  "AgentRunner checks actor presence on every request without transferring actor fields",
  async () => {
    // Keep the Worker module hooks local to this fixture.
    const fixture = fileURLToPath(new URL("./fixtures/ActorPresence.fixture.ts", import.meta.url));
    await promisify(execFile)("node", [...nodeLoaderArgs(fixture), fixture]);
  },
  { tags: ["unit", "provider:nanocode"] },
);
