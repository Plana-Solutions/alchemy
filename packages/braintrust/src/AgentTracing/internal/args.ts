/** A session owned by Braintrust's coding-agent runtime. */
export interface BraintrustSession {
  readonly agent: "claude" | "codex" | "antigravity";
  readonly id: string;
  readonly thread?: string;
}

/** Arguments for the official bt runtime. Pass BRAINTRUST_API_KEY only in
 * the child environment. The caller owns the lifetime of an attached process.
 */
export function braintrustTraceArgs(
  session: BraintrustSession,
  options: { readonly projectId: string; readonly plugin: string; readonly attach?: boolean },
) {
  return [
    "trace",
    "import",
    session.agent,
    session.id,
    "--destination",
    "project_logs:" + options.projectId,
    "--plugin",
    options.plugin,
    ...(options.attach ? ["--attach"] : []),
    ...(session.thread
      ? [
          "--additional-metadata",
          JSON.stringify({
            "t3.thread.id": session.thread,
            "t3.provider": session.agent,
          }),
        ]
      : []),
    "--no-input",
    "--json",
  ];
}
