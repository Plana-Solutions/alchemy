/** Named instances of T3's ACP Registry driver. Pass them to buildRuntime
 * as providers. Each agent negotiates its capabilities when T3 connects. */
import type { AcpAgentConfig, AcpProvider } from "./internal/ProviderPatches.ts";

export { ProviderError } from "./internal/ProviderPatches.ts";

/** One agent to register as a named provider. Build it with the functions below. */
export type ProviderSpec = AcpProvider;

/** The common fields every agent accepts. */
interface AgentBase {
  /**
   * The provider's id: its instance id, and the basis of its name in the
   * provider list. Starts with a letter; letters, digits, `-` and `_` only;
   * up to 64 characters. For example `"nanocode"`.
   */
  readonly id: string;
  /**
   * The name shown in the provider list.
   * @default the id, humanized by T3 Code
   */
  readonly name?: string;
  /** A hex or CSS color for the provider's accent. */
  readonly accentColor?: string;
  /**
   * Whether the provider is on by default. People can still turn it off.
   * @default true
   */
  readonly enabled?: boolean;
  /**
   * An ACP authentication method id to select. By default the agent's first
   * method is used.
   */
  readonly authMethodId?: string;
}

/** An agent from the official ACP Registry. */
export interface AcpRegistryAgentSpec extends AgentBase {
  /**
   * The agent's id in the official ACP Registry, for example `"devin"`.
   * Lowercase; starts with a letter or digit; letters, digits, `.`, `_` and
   * `-` only. The provider's icon is resolved from it.
   */
  readonly agentId: string;
  /**
   * Which distribution of the agent to run.
   * @default "auto"
   */
  readonly distribution?: "auto" | "binary" | "npx" | "uvx";
  /**
   * An executable on the server that overrides the distribution's,
   * keeping its arguments and environment.
   */
  readonly commandPath?: string;
}

/** A local ACP executable. */
export interface AcpLocalAgentSpec extends AgentBase {
  /** The executable to run, on `PATH` or an absolute path. */
  readonly command: string;
  /** Arguments passed to the executable. */
  readonly args?: readonly string[];
}

const base = (spec: AgentBase) => ({
  id: spec.id.trim(),
  displayName: spec.name?.trim() || undefined,
  accentColor: spec.accentColor?.trim() || undefined,
  enabled: spec.enabled ?? true,
});

/**
 * Registers an agent from the official ACP Registry. T3 Code fetches and runs
 * it on demand, identified by `agentId`.
 */
export const acpRegistryAgent = (spec: AcpRegistryAgentSpec): ProviderSpec => {
  const config: AcpAgentConfig = {
    source: "registry",
    agentId: spec.agentId.trim(),
    distribution: spec.distribution ?? "auto",
    ...(spec.commandPath?.trim() ? { commandPath: spec.commandPath.trim() } : {}),
    ...(spec.authMethodId?.trim() ? { authMethodId: spec.authMethodId.trim() } : {}),
  };
  return { ...base(spec), config };
};

/**
 * Registers a local ACP executable as a named provider. The command must be
 * installed in the image or on the server.
 */
export const acpLocalAgent = (spec: AcpLocalAgentSpec): ProviderSpec => {
  const config: AcpAgentConfig = {
    source: "local",
    commandPath: spec.command.trim(),
    commandArgs: spec.args ? [...spec.args] : [],
    ...(spec.authMethodId?.trim() ? { authMethodId: spec.authMethodId.trim() } : {}),
  };
  return { ...base(spec), config };
};
