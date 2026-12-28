// A scripted Claude: replies in the Messages streaming format and readers for its requests.

export type Block =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown };

export type Request = {
  tools?: { name: string }[];
  system?: unknown;
  messages: { role: string; content: string | Record<string, unknown>[] }[];
  thread?: { type: string; previous_message_id?: string };
};

export const model = "claude-opus-5-5";
export const endpoint = "https://api.anthropic.com/v1/messages";

export const say = (text: string): Block => ({ type: "text", text });
export const use = (id: string, name: string, input: unknown = {}): Block => ({
  type: "tool_use",
  id,
  name,
  input,
});

export function reply(id: string, blocks: Block[], input_tokens = 8): Response {
  const events = [
    {
      type: "message_start",
      message: {
        id,
        type: "message",
        role: "assistant",
        model,
        content: [],
        usage: { input_tokens, output_tokens: 0 },
      },
    },
    ...blocks.flatMap((block, index) => [
      {
        type: "content_block_start",
        index,
        content_block: block.type === "text" ? { ...block, text: "" } : { ...block, input: {} },
      },
      {
        type: "content_block_delta",
        index,
        delta:
          block.type === "text"
            ? { type: "text_delta", text: block.text }
            : { type: "input_json_delta", partial_json: JSON.stringify(block.input) },
      },
      { type: "content_block_stop", index },
    ]),
    {
      type: "message_delta",
      delta: {
        stop_reason: blocks.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn",
        stop_sequence: null,
      },
      usage: { output_tokens: 4 },
    },
    { type: "message_stop" },
  ];
  return new Response(
    events.map((event) => "event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n").join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

const blocks = (request: Request) =>
  request.messages.flatMap((message) =>
    typeof message.content === "string"
      ? [{ type: "text", text: message.content, role: message.role }]
      : message.content.map((block): Record<string, unknown> => ({ ...block, role: message.role })),
  );

/** The text of every tool result in the request, by the call it answers. */
export const results = (request: Request): Map<string, string> =>
  new Map(
    blocks(request)
      .filter((block) => block.type === "tool_result")
      .map((block) => [
        String(block.tool_use_id),
        typeof block.content === "string" ? block.content : JSON.stringify(block.content),
      ]),
  );

/** Everything the request tells the model, as one string to search. */
export const transcript = (request: Request): string => JSON.stringify(blocks(request));

/** What the request asks for: the call its newest tool result answers, or its newest user text. */
export function asked(request: Request): string {
  const last = blocks(request).findLast((block) => block.role === "user")!;
  return String(last.type === "tool_result" ? last.tool_use_id : last.text);
}
