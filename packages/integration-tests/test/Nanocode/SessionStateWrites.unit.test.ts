import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "@alchemy.run/test";
import { nodeLoaderArgs } from "alchemy/Util/Node";

test(
  "AgentSession reads prior state only for reads and conditional writes",
  async () => {
    // Isolate the Worker module hooks from other tests.
    const fixture = fileURLToPath(
      new URL("./fixtures/SessionStateWrites.fixture.ts", import.meta.url),
    );
    await promisify(execFile)("node", [...nodeLoaderArgs(fixture), fixture]);
  },
  { tags: ["unit", "provider:nanocode"] },
);
