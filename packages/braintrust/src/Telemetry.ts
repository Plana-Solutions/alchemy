import { check, Credentials, DEFAULT_API_BASE_URL } from "@distilled.cloud/braintrust/Credentials";
import { orDieCredentialsUnavailable } from "alchemy/Auth/Resolve";
import * as Binding from "alchemy/Binding";
import * as Output from "alchemy/Output";
import { layerOtlp, type OtlpOptions } from "alchemy/Telemetry";
import type * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { hostToken } from "./BraintrustBindings.ts";
import { PROJECT_LOG_UPDATE } from "./internal/ProjectLogsHttp.ts";
import type { Project } from "./Project.ts";

export type TelemetryProps<R = Project["Providers"]> = (
  | {
      /** Alchemy manages a per-host service account for this project. */
      readonly project: Project | Effect.Effect<Project, never, R>;
    }
  | {
      /** Existing project, with a dedicated token managed outside this stack. */
      readonly projectId: string | Config.Config<string>;
      /** Only grant this token Update on this project's traces. */
      readonly serviceToken: Config.Config<Redacted.Redacted<string>>;
      /** The Braintrust API origin for the existing project. */
      readonly apiBaseUrl?: string | Config.Config<string>;
    }
) & {
  /** Defaults to the physical name of the deployed host. */
  readonly serviceName?: OtlpOptions["serviceName"];
};

/**
 * Send Effect spans to a Braintrust project. The host's service account gets
 * permission to update project logs. Alchemy binds its token as a secret and
 * flushes the OTLP exporter at the end of each request.
 *
 * ### Trace a Worker or Function
 * **Example:** Provide the exporter on the host's initialization Effect
 * ```typescript
 * const project = Braintrust.Project("Support", {});
 * const live = Braintrust.Telemetry({ project });
 * ```
 *
 * ### Use an existing trace writer
 * **Example:** Supply a dedicated token when the deployer cannot mint one.
 * The stack does not create, scope, rotate or revoke this token. Grant it
 * only Update on Traces in the target project.
 * ```typescript
 * import * as Config from "effect/Config";
 *
 * const live = Braintrust.Telemetry({
 *   projectId: Config.String("BRAINTRUST_PROJECT_ID"),
 *   serviceToken: Config.Redacted("BRAINTRUST_TRACE_API_KEY"),
 * });
 * ```
 *
 * @layer
 * @provides Alchemy.Telemetry
 * @product Observability
 */
export const Telemetry = <R = never>(props: TelemetryProps<R>) =>
  Layer.unwrap(
    Effect.gen(function* () {
      if (globalThis.__ALCHEMY_RUNTIME__) return layerOtlp({});
      const host = yield* Binding.Host;
      if (!host)
        return yield* Effect.die(new Error("Braintrust.Telemetry requires a Worker or Function"));
      const { origin, key, projectId } = yield* destination(host.LogicalId, props);
      return layerOtlp({
        serviceName: props.serviceName,
        traces: {
          url: origin + "/otel/v1/traces",
          headers: {
            Authorization: Output.map(key, (secret) =>
              Redacted.make("Bearer " + Redacted.value(secret)),
            ),
            "x-bt-parent": Output.map(projectId, (id) => "project_id:" + id),
          },
        },
      });
    }),
  );

const destination = Effect.fnUntraced(function* <R>(hostId: string, props: TelemetryProps<R>) {
  if ("serviceToken" in props) {
    const id = (
      typeof props.projectId === "string" ? props.projectId : yield* props.projectId
    ).trim();
    if (!id) return yield* Effect.die(new Error("Braintrust.Telemetry requires a project ID"));
    const token = yield* props.serviceToken;
    if (!Redacted.value(token).startsWith("bt-st-"))
      return yield* Effect.die(
        new Error("Braintrust.Telemetry requires a dedicated service token"),
      );
    const origin = props.apiBaseUrl;
    const { apiBaseUrl } = yield* check({
      apiKey: token,
      apiBaseUrl: typeof origin === "string" || origin === undefined ? origin : yield* origin,
    }).pipe(orDieCredentialsUnavailable("Braintrust"));
    return { origin: apiBaseUrl, key: Output.literal(token), projectId: Output.literal(id) };
  }
  const project = Effect.isEffect(props.project) ? yield* props.project : props.project;
  const credentials = yield* Effect.serviceOption(Credentials);
  const origin = Option.isSome(credentials)
    ? (yield* credentials.value).apiBaseUrl
    : DEFAULT_API_BASE_URL;
  const token = yield* hostToken(hostId, "Braintrust.Telemetry", project, project.projectId, [
    PROJECT_LOG_UPDATE,
  ]);
  return { origin, key: token.key, projectId: project.projectId };
});
