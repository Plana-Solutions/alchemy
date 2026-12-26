import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import type { BraintrustSession } from "./args.ts";

export const opaque = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 32);
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export function threadIds(path: string) {
  // Local sessions still work when T3 is closed, upgrading or using a different schema.
  try {
    return readThreads(path);
  } catch {
    return new Map<string, string>();
  }
}

function readThreads(path: string) {
  const db = new Database(path, { readonly: true });
  try {
    const rows = db
      .query<{ native: string; thread: string }, []>(`
      SELECT json_extract(p.payload_json,'$.nativeThreadRef.nativeId') native, p.thread_id thread
      FROM orchestration_v2_projection_provider_threads p
      WHERE native IS NOT NULL ORDER BY p.updated_at`)
      .all();
    return new Map(
      rows.map(({ native, thread }) => [native, uuid.test(thread) ? thread : opaque(thread)]),
    );
  } finally {
    db.close();
  }
}

const sources: [BraintrustSession["agent"], string][] = [
  ["codex", ".codex/sessions/*/*/*/rollout-*.jsonl"],
  ["claude", ".claude/projects/*/*.jsonl"],
  [
    "antigravity",
    ".t3/userdata/providers/antigravity/*/*/brain/*/.system_generated/logs/transcript_full.jsonl",
  ],
  [
    "antigravity",
    ".gemini/{antigravity-cli,antigravity,antigravity-ide}/brain/*/.system_generated/logs/transcript_full.jsonl",
  ],
];

export function* discover(home: string) {
  for (const [agent, pattern] of sources) {
    for (const path of new Bun.Glob(pattern).scanSync({
      cwd: home,
      absolute: true,
      dot: true,
      followSymlinks: false,
      onlyFiles: true,
    })) {
      const id =
        agent === "antigravity"
          ? basename(dirname(dirname(dirname(path))))
          : basename(path, ".jsonl").slice(-36);
      if (!uuid.test(id)) continue;
      yield { agent, id, path };
    }
  }
}

export function importPath(home: string, { agent, id }: BraintrustSession) {
  switch (agent) {
    case "codex":
      return join(home, ".codex/sessions", "rollout-" + id + ".jsonl");
    case "claude":
      return join(home, ".claude/projects/alchemy", id + ".jsonl");
    case "antigravity":
      return join(
        home,
        ".gemini/antigravity-cli/brain",
        id,
        ".system_generated/logs/transcript_full.jsonl",
      );
  }
}

// bt starts at byte zero. Expose only complete, post-cutover records, starting
// with a new request. Keep the provider wire format intact for its translator.
export function snapshot(session: BraintrustSession, raw: string, since: number) {
  const lines: string[] = [];
  for (const line of raw.slice(0, raw.lastIndexOf("\n") + 1).split("\n")) {
    if (!line) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    const at = Date.parse(record?.timestamp ?? record?.created_at);
    if (!(at >= since)) continue;
    if (!lines.length) {
      switch (session.agent) {
        case "codex":
          if (record.type !== "event_msg" || record.payload?.type !== "task_started") continue;
          lines.push(
            JSON.stringify({
              type: "session_meta",
              timestamp: record.timestamp,
              payload: { id: session.id },
            }),
          );
          break;
        case "claude":
          if (
            record.type !== "user" ||
            record.isMeta ||
            record.isSidechain ||
            record.sessionId !== session.id ||
            (Array.isArray(record.message?.content) &&
              record.message.content.some((p: { type: string }) => p.type === "tool_result"))
          )
            continue;
          break;
        case "antigravity":
          if (record.type !== "USER_INPUT") continue;
      }
    }
    lines.push(line);
  }
  return lines.length ? lines.join("\n") + "\n" : "";
}
