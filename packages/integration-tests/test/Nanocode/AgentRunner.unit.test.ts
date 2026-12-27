import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "@alchemy.run/test";
import { nodeLoaderArgs } from "alchemy/Util/Node";

test(
  "AgentRunner reads metadata without loading the process declaration but gates writes on it",
  async () => {
    // Isolate the Worker module hooks and the runner's module-scoped cache.
    const fixture = fileURLToPath(new URL("./fixtures/AgentRunner.fixture.ts", import.meta.url));
    await promisify(execFile)("node", [...nodeLoaderArgs(fixture), fixture]);
  },
  { tags: ["unit", "provider:nanocode"] },
);
