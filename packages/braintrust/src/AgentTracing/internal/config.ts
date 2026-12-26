import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fromApiKey } from "@distilled.cloud/braintrust/Credentials";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import type { BraintrustSession } from "./args.ts";

export type TraceCredential =
  | {
      readonly type: "infisical";
      readonly binary: string;
      readonly projectId: string;
      readonly environment: string;
      readonly domain: string;
      readonly secret: string;
    }
  | { readonly type: "keychain"; readonly service: string; readonly account: string };

export interface AgentTracingProps {
  /** Braintrust project ID. Use project.projectId for an Alchemy project. */
  readonly projectId: string;
  /** Braintrust organization name. */
  readonly orgName: string;
  /** API origin for the organization. */
  readonly apiBaseUrl?: string;
  /** Absolute path to a bt executable supporting trace import --attach. */
  readonly binary: string;
  /** Reference to a trace-only credential. The key stays out of stack state and launchd. */
  readonly credential: TraceCredential;
  /** Agent transcripts to follow, including corresponding T3 sessions. */
  readonly agents: readonly BraintrustSession["agent"][];
}

export class TraceCredentialError extends Data.TaggedError("BraintrustTraceCredentialError")<{
  readonly source: TraceCredential["type"];
}> {}

export const traceCredentials = ({ credential: c, apiBaseUrl }: AgentTracingProps) =>
  Layer.unwrap(
    Effect.tryPromise({
      try: async () => {
        const [bin, ...args] =
          c.type === "infisical"
            ? [
                c.binary,
                "secrets",
                "get",
                c.secret,
                "--env=" + c.environment,
                "--projectId=" + c.projectId,
                "--domain=" + c.domain,
                "--plain",
              ]
            : [
                "/usr/bin/security",
                "find-generic-password",
                "-s",
                c.service,
                "-a",
                c.account,
                "-w",
              ];
        const { stdout } = await promisify(execFile)(bin!, args, {
          timeout: 15000,
          encoding: "utf8",
        });
        return fromApiKey({ apiKey: Redacted.make(stdout.trim()), apiBaseUrl });
      },
      catch: () => new TraceCredentialError({ source: c.type }),
    }),
  );
