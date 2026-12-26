import { sameValue } from "alchemy/Util/equal";
import { env, WorkerEntrypoint } from "cloudflare:workers";
import { Contracts } from "nanocode-ts";
import { type App, Forward, Gateway, Split } from "nanocode-ts/cloudflare";
import type { Service } from "nanocode-ts/cloudflare/sandbox";
import { storage } from "nanocode-ts/cloudflare/workspace";
import { active, post } from "../internal/authority.ts";
import { blobs, type BlobEnv } from "../internal/blobs.ts";
import { denyNetwork } from "../internal/denyNetwork.ts";
import { declaredBackend, httpsOnly, outbound } from "../internal/endpoints.ts";
import { guardEvents } from "../internal/guardEvents.ts";
import { authenticate, hostTool, mcpServers, onTurnComplete } from "../internal/runnerServices.ts";
import {
  sessionObject,
  type SessionStart as StartRequest,
  validOperation,
} from "../internal/sessionState.ts";
import type { AgentSettings } from "./Agent.ts";
import { deleteWorkspace, sessionWorkspacePrefix, workspacePrefix } from "./Workspace.ts";

type Env = App.Env &
  BlobEnv &
  Record<`MCP_${number}`, App.PrivateBinding> & {
    MCP_RESOLVER?: App.PrivateBinding;
    TOKEN?: string;
    AUTH?: App.PrivateBinding;
    authenticated?: { principal: App.Principal | null };
    stream?: { principal?: App.Principal };
    TURN_EVENTS?: App.PrivateBinding;
    SETTINGS: string;
    API_KEY?: string;
    AZURE_OPENAI_SUBDOMAIN?: string;
    AZURE_OPENAI_DEPLOYMENT?: string;
    AI?: Parameters<typeof Gateway.create>[0];
    GATEWAY_TOKEN?: string;
    GATEWAY_ID?: string;
    EGRESS?: App.PrivateBinding;
    TOOLS?: App.PrivateBinding;
    SANDBOX?: Service;
    WORKSPACE?: R2Bucket;
  };
const settings: AgentSettings = JSON.parse((env as Env).SETTINGS);
const children = typeof settings.subagents === "object" ? settings.subagents : undefined;

function egress(bindings: Env): App.PrivateBinding {
  if (bindings.EGRESS) return bindings.EGRESS;
  if (bindings.GATEWAY_ID && bindings.AI)
    return Gateway.create(bindings.AI, { id: bindings.GATEWAY_ID, token: bindings.GATEWAY_TOKEN });
  const wire = Contracts.wireProvider(settings.provider, settings.model);
  return Forward.create({
    async fetch(request) {
      if (request.headers.get("upgrade") === "websocket") return httpsOnly();
      if (request.method !== "POST" || !bindings.API_KEY || !request.body)
        return new Response(null, { status: 403 });
      // Resolved per request: a declared backend with a missing name refuses, and never falls back.
      const backend = declaredBackend(
        {
          type: settings.backend ?? (settings.region ? "bedrock" : "direct"),
          region: settings.region,
        },
        bindings,
      );
      const out = await outbound(wire, backend, bindings.API_KEY, {
        url: new URL(request.url),
        headers: request.headers,
        body: request.body,
      });
      if (!out) return new Response(null, { status: 403 });
      return fetch(out.url, {
        method: "POST",
        headers: out.headers,
        redirect: "manual",
        body: out.body,
        signal: request.signal,
        duplex: "half",
      } as RequestInit);
    },
  });
}

// Only service bindings can reach these named entrypoints.
export class ModelEgress extends WorkerEntrypoint<Env> {
  async fetch(request: Request) {
    if (!settings.guardModels) return new Response(null, { status: 404 });
    return egress(this.env).fetch(request);
  }
}

function processSession(request: Request) {
  const match = /^\/sessions\/([^/]+)(?:\/|$)/.exec(new URL(request.url).pathname);
  if (!match) return;
  try {
    const name = decodeURIComponent(match[1]!);
    if (name.startsWith(settings.process!.name + "/") && !name.includes("\0")) return name;
  } catch {
    return;
  }
}

export class SessionStart extends WorkerEntrypoint<Env> {
  async fetch(request: Request) {
    const keys = settings.process?.actorKeys;
    if (
      !keys?.length ||
      request.method !== "POST" ||
      !/^\/sessions\/[^/]+\/alchemy$/.test(new URL(request.url).pathname)
    )
      return new Response(null, { status: 404 });
    const name = processSession(request);
    const principal = await authenticate(request, this.env);
    if (!name || !principal || principal.read_only) return new Response(null, { status: 403 });
    const { actor, model, check } = (await request.json()) as StartRequest;
    if (!settings.models.includes(model) || !actor || keys.some((k) => !Object.hasOwn(actor, k)))
      return new Response(null, { status: 400 });
    const stub = sessionObject(this.env.SESSIONS, principal.account, name);
    const selected = Object.fromEntries(keys.map((k) => [k, actor[k]]));
    const ok = check
      ? sameValue(await stub.alchemyActor(), selected)
      : await stub.alchemyStart(selected, model);
    return new Response(null, { status: ok ? 204 : 403 });
  }
}

async function started(bindings: Env, principal: App.Principal, name: string) {
  if (!settings.process) return true;
  if (!name.startsWith(settings.process.name + "/")) return false;
  return (
    !settings.process.actorKeys.length ||
    !!(await sessionObject(bindings.SESSIONS, principal.account, name).alchemyActor())
  );
}

type Runner = ReturnType<typeof Split.create<Env>>;
interface Catalog extends Pick<AgentSettings, "instructions" | "tools"> {
  limits?: Record<string, { maxTokens: number; contextWindow: number }>;
  codeMode?: "none" | "native" | "shared";
}
function createRunner({ instructions, tools, limits, codeMode }: Catalog): Runner {
  const enableWorkspace =
    !!settings.workspace && (codeMode !== "shared" || settings.sharedWorkspace !== false);
  return Split.create<Env>({
    hands: "attached",
    async authenticate(request, bindings) {
      const principal = bindings.authenticated
        ? bindings.authenticated.principal
        : await authenticate(request, bindings);
      if (
        principal &&
        settings.process &&
        !(await started(bindings, principal, processSession(request) ?? ""))
      )
        return null;
      if (principal && bindings.stream) bindings.stream.principal = principal;
      return principal;
    },
    egress: (bindings) => (settings.guardModels ? bindings.TOOLS! : egress(bindings)),
    codeMode: { fetch: denyNetwork },
    instructions,
    subagents: !!settings.subagents,
    durableSubagents: children?.durable,
    maxConcurrentSubagents: children?.concurrency,
    subagentBudgets: children?.budgets,
    active,
    activeCacheMs: 0,
    mcp:
      settings.mcp?.length || (env as Env).MCP_RESOLVER
        ? mcpServers(settings.mcp ?? [])
        : undefined,
    ...settings.runtime,
    onTurnComplete: (env as Env).TURN_EVENTS ? onTurnComplete : undefined,
    workspace: enableWorkspace
      ? {
          cwd: settings.workspace!.cwd,
          maxFileBytes: settings.workspace!.maxFileBytes,
          sandbox: (bindings) => bindings.SANDBOX,
          ...((env as Env).WORKSPACE
            ? {
                shellInstructions: settings.workspace!.instructions,
                pythonInstructions:
                  "Python runs in a separate sandbox. Only /workspace persists between commands.",
                storage: async ({ account, object, scope }, bindings) =>
                  storage(
                    bindings.WORKSPACE!,
                    await workspacePrefix(account, object, scope),
                    settings.workspace?.maxFileBytes,
                  ),
              }
            : {}),
          blobs: (authority, bindings) => blobs(authority.account_id, bindings),
          externalThresholdBytes: (env as Env).BLOB_THRESHOLD
            ? Number((env as Env).BLOB_THRESHOLD)
            : undefined,
        }
      : false,
    tools: tools
      ? {
          definitions: tools,
          call: (call, bindings, signal) => hostTool("call", call, bindings, signal),
          recover: settings.recover
            ? (call, bindings, signal) => hostTool("recover", call, bindings, signal)
            : undefined,
        }
      : undefined,
    limits({ provider, model }) {
      if (provider !== settings.provider || !model || !settings.models.includes(model))
        throw new Error("Model unavailable on this runner");
      return {
        auto_compact_window_tokens:
          settings.autoCompactWindowTokens ?? limits?.[model]?.contextWindow,
        max_tokens:
          settings.maxTokens ?? limits?.[model]?.maxTokens ?? (settings.region ? 8192 : undefined),
      };
    },
  });
}

// Cache only a completed runner. Cloudflare promises tied to an in-flight
// service binding request cannot be shared with another request.
let cached: { readonly runner: Runner; readonly codeMode?: Catalog["codeMode"] } | undefined;
async function runnerFor(bindings: Env) {
  if (cached) return cached;
  if (!settings.process) return (cached = { runner: createRunner(settings) });
  const response = await bindings.TOOLS!.fetch(new Request("https://tools/declaration"));
  if (!response.ok) throw new Error("Cannot load Nanocode process declaration");
  const config: Catalog = await response.json();
  return (cached ??= { runner: createRunner(config), codeMode: config.codeMode });
}

function directTurnBody<T extends Record<string, unknown>>(body: T): T {
  return {
    web_search: false,
    ...body,
    ...(settings.provider === "claude"
      ? { claude_orchestration: "direct" }
      : settings.provider === "codex"
        ? { codex_orchestration: "direct" }
        : {}),
  };
}

const MAX_REWRITE_BODY_BYTES = 16 * 1024 * 1024;

async function readBoundedText(request: Request, limit: number): Promise<string | undefined> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) return undefined;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    total += chunk.value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(chunk.value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

type RewriteResult =
  | { readonly ok: true; readonly request: Request }
  | { readonly ok: false; readonly response: Response };

async function rewriteTurnRequest(
  request: Request,
  options?: { readonly allowEmpty?: boolean },
): Promise<RewriteResult> {
  const raw = await readBoundedText(request, MAX_REWRITE_BODY_BYTES);
  if (raw === undefined) {
    return { ok: false, response: Response.json({ error: "request body too large" }, { status: 413 }) };
  }
  let body: unknown;
  if (!raw.trim()) {
    if (!options?.allowEmpty) {
      const headers = new Headers(request.headers);
      headers.delete("content-length");
      return {
        ok: true,
        request: new Request(request.url, {
          method: request.method,
          headers,
          body: raw,
          signal: request.signal,
        }),
      };
    }
    body = {};
  } else {
    try {
      body = JSON.parse(raw);
    } catch {
      if (options?.allowEmpty) {
        // AppRunner.handleWarm falls back to `{}` on invalid JSON; normalize it so shared orchestration stays direct.
        body = {};
      } else {
        const headers = new Headers(request.headers);
        headers.delete("content-length");
        return {
          ok: true,
          request: new Request(request.url, {
            method: request.method,
            headers,
            body: raw,
            signal: request.signal,
          }),
        };
      }
    }
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    if (options?.allowEmpty) {
      body = {};
    } else {
      const headers = new Headers(request.headers);
      headers.delete("content-length");
      return {
        ok: true,
        request: new Request(request.url, {
          method: request.method,
          headers,
          body: raw,
          signal: request.signal,
        }),
      };
    }
  }
  const encoded = JSON.stringify(directTurnBody(body as Record<string, unknown>));
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  if (!headers.has("content-type")) headers.set("content-type", "application/json");
  return {
    ok: true,
    request: new Request(request.url, {
      method: request.method,
      headers,
      body: encoded,
      signal: request.signal,
    }),
  };
}

type Entry = InstanceType<Runner["SessionRunner"]>;
export class SessionRunner extends WorkerEntrypoint<Env> {
  async #entry() {
    const { runner } = await runnerFor(this.env);
    return new runner.SessionRunner(this.ctx, this.env);
  }
  async cancel(...args: Parameters<Entry["cancel"]>) {
    return (await this.#entry()).cancel(...args);
  }
  async events(...args: Parameters<Entry["events"]>) {
    return (await this.#entry()).events(...args);
  }
  async evict(...args: Parameters<Entry["evict"]>) {
    return (await this.#entry()).evict(...args);
  }
  async files(...args: Parameters<Entry["files"]>) {
    return (await this.#entry()).files(...args);
  }
  async readTurn(...args: Parameters<Entry["readTurn"]>) {
    return (await this.#entry()).readTurn(...args);
  }
  async resume(...args: Parameters<Entry["resume"]>) {
    return (await this.#entry()).resume(...args);
  }
  async sideQuestion(...args: Parameters<Entry["sideQuestion"]>) {
    return (await this.#entry()).sideQuestion(...args);
  }
  async subagents(...args: Parameters<Entry["subagents"]>) {
    return (await this.#entry()).subagents(...args);
  }
  async turn(...args: Parameters<Entry["turn"]>) {
    const { runner, codeMode } = await runnerFor(this.env);
    const entry = new runner.SessionRunner(this.ctx, this.env);
    if (codeMode === "shared") {
      const [call, req] = args;
      const rewritten = await rewriteTurnRequest(req);
      if (!rewritten.ok) return rewritten.response;
      return entry.turn(call, rewritten.request);
    }
    return entry.turn(...args);
  }
  async warm(...args: Parameters<Entry["warm"]>) {
    const { runner, codeMode } = await runnerFor(this.env);
    const entry = new runner.SessionRunner(this.ctx, this.env);
    if (codeMode === "shared") {
      const [call, req] = args;
      const rewritten = await rewriteTurnRequest(req, { allowEmpty: true });
      if (!rewritten.ok) return rewritten.response;
      return entry.warm(call, rewritten.request);
    }
    return entry.warm(...args);
  }
  async warmCount(...args: Parameters<Entry["warmCount"]>) {
    return (await this.#entry()).warmCount(...args);
  }
}
export default {
  async fetch(request: Request, bindings: Env, ctx: Parameters<Runner["fetch"]>[2]) {
    const { runner, codeMode } = await runnerFor(bindings);
    const path = new URL(request.url).pathname;
    const state =
      (request.method === "POST" || request.method === "GET") &&
      /^\/sessions\/[^/]+\/alchemy$/.test(path);
    const readModel = state && request.method === "GET";
    if (!state && (request.method !== "DELETE" || !settings.deleteSessions)) {
      let forwarded = request;
      let authenticated: Env["authenticated"];
      const turnOrWarm =
        codeMode === "shared" &&
        request.method === "POST" &&
        /^\/sessions\/[^/]+\/(turns(?:\/[^/]+)?|warm)$/.exec(path);
      if (turnOrWarm) {
        const principal = await authenticate(request, bindings);
        authenticated = { principal };
        if (principal) {
          const rewritten = await rewriteTurnRequest(request, {
            allowEmpty: turnOrWarm[1] === "warm",
          });
          if (!rewritten.ok) return rewritten.response;
          forwarded = rewritten.request;
        }
      }
      try {
        const nextBindings = authenticated ? { ...bindings, authenticated } : bindings;
        if (!bindings.AUTH) return await runner.fetch(forwarded, nextBindings, ctx);
        // The SDK validates hand tokens in the session without calling authenticate.
        const stream: NonNullable<Env["stream"]> = {};
        const response = await runner.fetch(forwarded, { ...nextBindings, stream }, ctx);
        return stream.principal ? guardEvents(response, stream.principal, bindings.AUTH) : response;
      } catch (error) {
        // RPC reads throw on deletion while the object fetch routes return 410.
        if (error instanceof Error && error.name === "Lease.DeletedError")
          return Response.json({ error: "session deleted" }, { status: 410 });
        throw error;
      }
    }
    const principal = await authenticate(request, bindings);
    if (!principal || (principal.read_only && !readModel))
      return new Response(null, { status: 401 });
    const match = /^\/sessions\/([^/]+)$/.exec(state ? path.slice(0, -"/alchemy".length) : path);
    if (!match) return new Response(null, { status: 404 });
    let name: string;
    try {
      name = decodeURIComponent(match[1]!);
    } catch {
      return new Response(null, { status: 400 });
    }
    if (!name || name.includes("\0")) return new Response(null, { status: 400 });
    if (state && !(await started(bindings, principal, name)))
      return new Response(null, { status: 412 });
    if (state) {
      const url = new URL(request.url);
      const stub = sessionObject(bindings.SESSIONS, principal.account, name);
      if (readModel && url.searchParams.has("exists"))
        return Response.json({ exists: !!(await stub.alchemySessionId()) });
      if (readModel && url.searchParams.has("history")) {
        const take = Number(url.searchParams.get("take") ?? 50);
        const after = url.searchParams.has("after")
          ? Number(url.searchParams.get("after"))
          : undefined;
        if (
          !Number.isSafeInteger(take) ||
          take < 0 ||
          (after !== undefined && (!Number.isSafeInteger(after) || after < 0))
        )
          return new Response(null, { status: 400 });
        const order = url.searchParams.get("order") === "desc" ? "desc" : "asc";
        let { head } = await stub.alchemyIndex();
        url.pathname = path.slice(0, -"alchemy".length) + "events";
        for (;;) {
          url.search = "?after=" + head.cursor;
          const stream: NonNullable<Env["stream"]> = {};
          const response = await runner.fetch(
            new Request(url, {
              headers: {
                authorization: request.headers.get("authorization")!,
                accept: "application/json",
              },
              signal: request.signal,
            }),
            { ...bindings, stream },
            ctx,
          );
          if (!response.ok) return response;
          if (stream.principal?.account !== principal.account)
            return new Response(null, { status: 403 });
          const page: Contracts.LogPage = await response.json();
          const more = page.has_more && !Contracts.isChildSeq(page.next_cursor);
          const result = await stub.alchemyIndex({
            head,
            events: page.events,
            history: more ? undefined : { order, take: Math.min(take, 500), after },
          });
          if (result.snapshot) return Response.json(result.snapshot);
          if (result.head.cursor <= head.cursor) return new Response(null, { status: 502 });
          head = result.head;
        }
      }
      const action = readModel ? { op: "model" } : await request.json().catch(() => undefined);
      if (!validOperation(action)) return new Response(null, { status: 400 });
      if (
        (action.op === "select" || action.op === "change") &&
        !settings.models.includes(action.model)
      )
        return new Response(null, { status: 422 });
      const result = await stub.alchemyState(action);
      return Response.json({ result });
    }
    if (settings.process && !name.startsWith(settings.process.name + "/"))
      return new Response(null, { status: 403 });
    if (settings.process?.externalSandbox) {
      const session_id = await sessionObject(
        bindings.SESSIONS,
        principal.account,
        name,
      ).alchemySessionId();
      if (session_id) {
        const removed = await post(bindings.TOOLS!, "remove", {
          account_id: principal.account,
          session_name: name,
          session_id,
        });
        if (!removed.ok) return new Response(null, { status: 503 });
      }
    }
    const deleted = await runner.deleteSession(bindings, { account: principal.account, name });
    if (deleted && bindings.WORKSPACE) {
      try {
        await deleteWorkspace(
          bindings.WORKSPACE,
          await sessionWorkspacePrefix(bindings.SESSIONS, principal.account, name),
        );
      } catch {
        // Deleting the session again repeats both steps.
        return new Response(null, { status: 503 });
      }
    }
    if (deleted && settings.process) {
      try {
        await sessionObject(bindings.SESSIONS, principal.account, name).alchemyResetDeleted();
      } catch (error) {
        if (!(error instanceof Error && error.message.includes("Nanocode session deleted")))
          throw error;
      }
    }
    return new Response(null, { status: deleted ? 204 : 503 });
  },
};
