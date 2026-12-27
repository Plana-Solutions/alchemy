import type { LiveTool, SessionLive, SessionItem } from "@alchemy.run/ai/Session";
import type { Contracts } from "nanocode-ts";
import { LiveEvent } from "nanocode-ts/client";

export function agentEvent(event: Contracts.LoggedEvent) {
  const envelope = event.event as {
    source?: string;
    event?: { type: string; payload: Record<string, unknown> };
  };
  if (envelope?.source === "agent" && envelope.event?.payload) return envelope.event;
}

type Block = { type?: string; text?: string };

function formatBlocks(blocks: readonly Block[]): string {
  return blocks
    .map((block) => {
      if (!block || typeof block !== "object") return "[image]";
      if (typeof block.text === "string") return block.text;
      if (block.type === "input_file" || block.type === "file" || block.type === "document")
        return "[file]";
      return "[image]";
    })
    .join("\n");
}

function structuredFallback(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if ("structuredContent" in obj && obj.structuredContent !== undefined) {
      return typeof obj.structuredContent === "string"
        ? obj.structuredContent
        : JSON.stringify(obj.structuredContent);
    }
    if (Array.isArray(obj.content)) return formatBlocks(obj.content as Block[]);
  }
  return typeof value === "string" ? value : JSON.stringify(value);
}

function toolResult(p: Record<string, unknown>) {
  const raw = p.result;
  if (Array.isArray(raw)) {
    return {
      isError: p.status !== "completed",
      output: formatBlocks(raw as Block[]),
    };
  }
  const result = raw as {
    output?: string | Block[];
    content_blocks?: Block[];
    text?: string;
    success?: boolean;
  } | null;
  const output = result?.output ?? result?.content_blocks ?? result?.text;
  return {
    isError: result?.success === undefined ? p.status !== "completed" : !result.success,
    output: Array.isArray(output)
      ? formatBlocks(output)
      : (output ?? structuredFallback(p.structured_result)),
  };
}

export function itemOf(event: Contracts.LoggedEvent, steers: Set<string>): SessionItem | undefined {
  const agent = agentEvent(event);
  if (!agent) return;
  const { type, payload: p } = agent;
  switch (type) {
    case "input.accepted":
      // Nanocode records a steer both when accepted and when consumed.
      if (p.kind === "steer" && typeof p.request_id === "string") {
        if (steers.has(p.request_id)) return;
        steers.add(p.request_id);
      }
      if (typeof p.input === "string") return { type: "user", text: p.input };
      if (Array.isArray(p.input)) {
        const text = p.input.flatMap((part) =>
          part?.type === "text" && typeof part.text === "string" ? [part.text] : [],
        );
        return { type: "user", text: text.join("\n") };
      }
      break;
    case "assistant.message":
      return { type: "assistant", text: String(p.text), toolCalls: [] };
    case "tool.call":
      return {
        type: "assistant",
        text: "",
        toolCalls: [{ id: String(p.call_id), name: String(p.tool), input: p.arguments }],
      };
    case "tool.result": {
      return {
        type: "tool",
        callId: String(p.call_id),
        name: String(p.tool),
        ...toolResult(p),
      };
    }
  }
}

export const publishedProgress = [
  "model.call.started",
  "tool.call",
  "tool.notification",
  "tool.result",
];

// The SDK's animated Transcript queues rendering on timers. Both the Durable
// Object index and the live harness need the next SessionLive synchronously.
function append(previous: string, delta: unknown, offset: unknown, received: number) {
  const text = String(delta);
  const overlap = typeof offset === "number" ? Math.max(0, received - offset) : 0;
  return previous + text.slice(overlap);
}

const outputLimit = 4096;

function liveOutput(output: string, previous?: string) {
  if (previous && output.length < outputLimit) return (previous + output).slice(-outputLimit);
  const tail = output.slice(-outputLimit);
  // A slice can pin the entire result in V8. Join two nonempty parts so
  // V8 copies just the tail, preserving even unpaired UTF-16 surrogates.
  return output.length > outputLimit ? [tail[0], tail.slice(1)].join("") : tail;
}

export class Progress {
  private readonly received = new Map<unknown, number>();

  reset(): SessionLive {
    this.received.clear();
    return { text: "", tools: [] };
  }

  update(
    event: Contracts.LoggedEvent,
    published: boolean,
    live: SessionLive = { text: "", tools: [] },
    timed?: (tool: LiveTool) => void,
  ): SessionLive | undefined {
    const agent = agentEvent(event);
    if (!agent || publishedProgress.includes(agent.type) !== published) return;
    if (agent.type === "model.call.started") {
      return this.reset();
    }
    const frame = LiveEvent.fromLogged(event);
    if (!frame) return;
    switch (frame.type) {
      case "text": {
        const have = this.received.get(frame.item) ?? 0;
        const text = append(live.text, frame.delta, frame.offset, have);
        if (text === live.text) return;
        this.received.set(
          frame.item,
          Math.max(have, typeof frame.offset === "number" ? frame.offset : have) +
            text.length -
            live.text.length,
        );
        return { ...live, text };
      }
      case "reasoning":
        return { ...live, reasoning: (live.reasoning ?? "") + String(frame.delta) };
      case "tool_input":
      case "tool_start":
      case "tool_output":
      case "tool_end": {
        const callId = String(frame.call_id);
        const previous = live.tools.find((tool) => tool.callId === callId);
        const tool: LiveTool = {
          callId,
          name: typeof frame.name === "string" ? frame.name : (previous?.name ?? ""),
          parent: typeof frame.parent === "string" ? frame.parent : previous?.parent,
          input: frame.args ?? previous?.input,
          status: "in_progress",
        };
        let next = tool;
        if (frame.type === "tool_input") {
          if (previous && previous.status !== "pending") return;
          const input = typeof previous?.input === "string" ? previous.input : "";
          const value = append(input, frame.delta, frame.offset, input.length);
          if (previous && value === input) return;
          next = { ...tool, status: "pending", input: value };
        }
        if (frame.type === "tool_output")
          next = { ...tool, output: liveOutput(String(frame.text), previous?.output) };
        if (frame.type === "tool_end") {
          const { output, isError } = toolResult(agent.payload);
          next = { ...tool, status: isError ? "failed" : "completed", output: liveOutput(output) };
        }
        if (frame.type === "tool_start" || frame.type === "tool_end") timed?.(next);
        const tools = previous
          ? live.tools.map((t) => (t === previous ? next : t))
          : [...live.tools, next];
        return { ...live, tools };
      }
    }
  }
}
