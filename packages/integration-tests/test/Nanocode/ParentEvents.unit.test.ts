import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "@alchemy.run/test";
import { nodeLoaderArgs } from "alchemy/Util/Node";

test(
  "AgentRunner sends only parent events to the transcript index",
  async () => {
    // Keep the Worker module hooks local to this fixture.
    const fixture = fileURLToPath(new URL("./fixtures/ParentEvents.fixture.ts", import.meta.url));
    await promisify(execFile)("node", [...nodeLoaderArgs(fixture), fixture]);
  },
  { tags: ["unit", "provider:nanocode"] },
);
