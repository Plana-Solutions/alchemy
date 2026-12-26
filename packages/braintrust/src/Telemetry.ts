import { Credentials, DEFAULT_API_BASE_URL } from "@distilled.cloud/braintrust/Credentials";
import * as Binding from "alchemy/Binding";
import * as Output from "alchemy/Output";
import { layerOtlp, type OtlpOptions } from "alchemy/Telemetry";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { hostToken } from "./BraintrustBindings.ts";
import { PROJECT_LOG_UPDATE } from "./internal/ProjectLogsHttp.ts";
import type { Project } from "./Project.ts";

export interface TelemetryProps {
  /** The project that receives the host's traces. */
  readonly project: Project;
  /** Defaults to the physical name of the deployed host. */
  readonly serviceName?: OtlpOptions["serviceName"];
}

/**
 * Send Effect spans to a Braintrust project. The host's service account gets
 * permission to update project logs. Alchemy binds its token as a secret and
 * flushes the OTLP exporter at the end of each request.
 *
 * ### Trace a Worker or Function
 * **Example:** Provide the exporter on the host's initialization Effect
 * ```typescript
 * const project = yield* Braintrust.Project("Support", {});
 * const live = Braintrust.Telemetry({ project });
 * ```
 *
 * @layer
 * @provides Alchemy.Telemetry
 * @product Observability
 */
export const Telemetry = ({ project, serviceName }: TelemetryProps) =>
  Layer.unwrap(
    Effect.gen(function* () {
      if (globalThis.__ALCHEMY_RUNTIME__) return layerOtlp({});
      const host = yield* Binding.Host;
      if (!host)
        return yield* Effect.die(new Error("Braintrust.Telemetry requires a Worker or Function"));
      const credentials = yield* Effect.serviceOption(Credentials);
      const origin = Option.isSome(credentials)
        ? (yield* credentials.value).apiBaseUrl
        : DEFAULT_API_BASE_URL;
      const token = yield* hostToken(
        host.LogicalId,
        "Braintrust.Telemetry",
        project,
        project.projectId,
        [PROJECT_LOG_UPDATE],
      );
      return layerOtlp({
        serviceName,
        traces: {
          url: origin + "/otel/v1/traces",
          headers: {
            Authorization: Output.map(token.key, (key) =>
              Redacted.make("Bearer " + Redacted.value(key)),
            ),
            "x-bt-parent": Output.map(project.projectId, (id) => "project_id:" + id),
          },
        },
      });
    }),
  );
