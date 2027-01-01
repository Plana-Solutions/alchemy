import { appendFile } from "node:fs/promises";
import type { ServerExtension } from "../src/Runtime.ts";

export default {
  async start({ version }) {
    const log = process.env.T3_RUNTIME_PROBE;
    if (!log) return;
    await appendFile(log, `start ${version}\n`);
    return () => appendFile(log, `stop ${version}\n`);
  },
} satisfies ServerExtension;
