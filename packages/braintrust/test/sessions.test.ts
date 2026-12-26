import { expect, test } from "bun:test";
import { braintrustTraceArgs } from "../src/AgentTracing/internal/args.ts";
import { snapshot, importPath, threadIds } from "../src/AgentTracing/internal/sessions.ts";
import redact from "../src/internal/redact.mjs";

const id = "01234567-1234-1234-1234-0123456789ab";
const since = Date.parse("2026-01-02T00:00:00Z");
const timestamp = new Date(since).toISOString();
const old = new Date(since - 1).toISOString();
const record = (value: unknown) => JSON.stringify(value) + "\n";

test("starts a continued Codex session at the first new task", () => {
  const session = { id, agent: "codex" } as const;
  const start = { type: "event_msg", payload: { type: "task_started" }, timestamp };
  const input =
    record({ ...start, timestamp: old }) +
    record({ timestamp, type: "response_item", payload: "previous reply" }) +
    record(start) +
    record({ timestamp, type: "response_item", payload: "new reply" }) +
    '{"partial":';
  const result = snapshot(session, input, since);
  expect(
    result
      .split("\n")
      .slice(0, -1)
      .map((s) => JSON.parse(s).type),
  ).toEqual(["session_meta", "event_msg", "response_item"]);
  expect(result).not.toContain("previous");
  expect(result).toContain("new reply");
});

test("resuming Claude during a tool call skips the previous turn", () => {
  const session = { id, agent: "claude" } as const;
  const user = { sessionId: id, type: "user", timestamp };
  const next = record({ ...user, message: { content: "new question" } });
  expect(
    snapshot(
      session,
      record({ ...user, message: { content: [{ type: "tool_result" }] } }) +
        record({ ...user, isMeta: true }) +
        next,
      since,
    ),
  ).toBe(next);
});

test("Antigravity exposes only new native requests and their responses", () => {
  const session = { id, agent: "antigravity" } as const;
  const turn =
    record({ type: "USER_INPUT", created_at: timestamp }) +
    record({ type: "PLANNER_RESPONSE", created_at: timestamp });
  expect(snapshot(session, record({ type: "USER_INPUT", created_at: old }) + turn, since)).toBe(
    turn,
  );
  expect(importPath("/home", session)).toEndWith(
    id + "/.system_generated/logs/transcript_full.jsonl",
  );
});

test("bt owns the session and gets the T3 reference as metadata", () => {
  const args = braintrustTraceArgs(
    { id, agent: "claude", thread: "thread" },
    { projectId: "project", plugin: "/redact.mjs", attach: true },
  );
  expect(args.slice(0, 4)).toEqual(["trace", "import", "claude", id]);
  expect(args).toContain("--attach");
  expect(JSON.parse(args[args.indexOf("--additional-metadata") + 1]!)).toEqual({
    "t3.thread.id": "thread",
    "t3.provider": "claude",
  });
});

test("redaction preserves native span identity, tool calls and usage", () => {
  const span = {
    span_id: id,
    span_parents: ["parent"],
    metrics: { tokens: 25 },
    input: [
      { role: "developer", content: "hidden" },
      { role: "system", content: "hidden" },
      {
        role: "user",
        content:
          "<USER_REQUEST>\n<t3_code_instructions>hidden</t3_code_instructions><user_request>\n[T3 Code: the agent in T3 thread abc]\n\nhello</user_request><runtime_info>hidden</runtime_info>",
      },
    ],
    output: [
      { type: "thinking", thinking: "hidden" },
      {
        type: "tool_use",
        input: { command: "password=hidden", token: "hidden", api_key: "hidden" },
      },
    ],
  };
  const result = redact(span);
  expect(JSON.stringify(result)).not.toContain("hidden");
  expect(result.input).toEqual([{ role: "user", content: "hello" }]);
  expect(result.output[0].type).toBe("tool_use");
  expect(result.metrics.tokens).toBe(25);
  expect(result.span_id).toBe(id);
  expect(result.span_parents).toEqual(["parent"]);
});

test("T3 attribution is optional when its database is unavailable", () => {
  expect(threadIds("/nonexistent/braintrust-test/state.sqlite").size).toBe(0);
});

test("masks Braintrust keys and structured credentials while preserving usage", () => {
  const clean = redact({
    output: [
      { type: "reasoning_text", text: "hidden" },
      { type: "text", text: "bt-st-hidden1234567890 bt-ik-hidden1234567890" },
    ],
    session_token: "hidden",
    metrics: { prompt_tokens: 29 },
  });
  expect(JSON.stringify(clean)).not.toContain("hidden");
  expect(clean.metrics.prompt_tokens).toBe(29);
});

test("large tool outputs cannot block or partially expose a span", () => {
  const block = "word ".repeat(16000);
  const result = redact({
    input: 'command: "MY_API_TOKEN=hidden"',
    output: ["hidden".repeat(200000), block, block, "password=hidden"],
    span_id: id,
    metrics: { tokens: 42 },
  });
  expect(result.output.slice(0, 3)).toEqual([
    "[oversized content omitted]",
    block,
    "[oversized content omitted]",
  ]);
  expect(JSON.stringify(result)).not.toContain("hidden");
  expect(result.span_id).toBe(id);
  expect(result.metrics.tokens).toBe(42);
});

test("redaction fast paths still mask each credential format", () => {
  for (const text of [
    "bAsIc hidden",
    "-----BEGIN PRIVATE KEY-----hidden",
    "AKIAhidden123456789",
    "AIzaHidden123456789",
    "github_pat_hidden123456789",
    "eyJhidden.abc.xyz",
    "https://hidden@example.org",
    "--token hidden",
    "clientSecret:hidden",
  ]) {
    expect(redact({ output: text }).output.toLowerCase()).not.toContain("hidden");
  }
});
