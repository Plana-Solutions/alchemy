import type { SessionEntry } from "@alchemy.run/ai/Session";
import * as Cloudflare from "@alchemy.run/cloudflare";
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Schedule from "effect/Schedule";
import CodeModeCloudflareWorker from "./fixtures/CodeModeCloudflareWorker.ts";

const providers = Cloudflare.providers();
const { test, beforeAll, afterAll, deploy, destroy } = Test.make({ providers });
const stack = Alchemy.Stack(
  "NanocodeCodeModeCloudflare",
  { providers, state: Cloudflare.state() },
  Effect.gen(function* () {
    const worker = yield* CodeModeCloudflareWorker;
    return { url: worker.url.as<string>() };
  }),
);
const deployed = beforeAll(Effect.andThen(destroy(stack), deploy(stack)), { timeout: 120_000 });
afterAll(destroy(stack));

test(
  "Nanocode.CodeModeNative executes AI.CodeMode tools in Nanocode's native cell on Cloudflare",
  Effect.gen(function* () {
    const { url } = yield* deployed;
    const client = HttpClient.filterStatusOk(yield* HttpClient.HttpClient);
    const result = (yield* client
      .get(new URL("/native?id=run1", url).href)
      .pipe(
        Effect.flatMap((response) => response.json),
        Effect.retry({ times: 4, schedule: Schedule.exponential("1 second") }),
      )) as { reply: string; items: SessionEntry[] };
    expect(result.reply).toContain("42");
    expect(result.reply).toContain("107");
    const tools = result.items
      .filter(({ item }) => item.type === "tool")
      .map(({ item }) => (item.type === "tool" ? item.name : ""));
    expect(tools).toContain("exec");
    expect(tools).toContain("add");
    expect(tools).not.toContain("codemode");
  }),
  { timeout: 120_000, tags: ["provider:cloudflare", "provider:nanocode", "provider:anthropic", "live"] },
);

test(
  "Nanocode.CodeModeNative hybrid mode mixes direct multimodal AI.Tool alongside native exec cells on Cloudflare",
  Effect.gen(function* () {
    const { url } = yield* deployed;
    const client = HttpClient.filterStatusOk(yield* HttpClient.HttpClient);
    const result = (yield* client
      .get(new URL("/hybrid?id=run1", url).href)
      .pipe(
        Effect.flatMap((response) => response.json),
        Effect.retry({ times: 4, schedule: Schedule.exponential("1 second") }),
      )) as { reply: string; items: SessionEntry[]; hasPngBase64InHistory: boolean };
    expect(result.reply).toContain("42");
    expect(result.reply).toContain("211");
    expect(result.reply.toLowerCase()).toContain("blue");
    expect(result.hasPngBase64InHistory).toBe(false);
    const tools = result.items
      .filter(({ item }) => item.type === "tool" && !item.isError)
      .map(({ item }) => (item.type === "tool" ? item.name : ""));
    expect(tools).toContain("exec");
    expect(tools).toContain("add");
    expect(tools).toContain("inspect_swatch");
    expect(tools).not.toContain("codemode");
  }),
  { timeout: 120_000, tags: ["provider:cloudflare", "provider:nanocode", "provider:anthropic", "live"] },
);

test(
  "AI.CodeModeAsync + AICloudflare.EvalWorkerLoader mixes shared codemode with direct multimodal AI.Tool on Nanocode",
  Effect.gen(function* () {
    const { url } = yield* deployed;
    const client = HttpClient.filterStatusOk(yield* HttpClient.HttpClient);
    const result = (yield* client
      .get(new URL("/shared?id=run1", url).href)
      .pipe(
        Effect.flatMap((response) => response.json),
        Effect.retry({ times: 4, schedule: Schedule.exponential("1 second") }),
      )) as { reply: string; items: SessionEntry[]; hasPngBase64InHistory: boolean };
    expect(result.reply).toContain("42");
    expect(result.reply).toContain("123");
    expect(result.reply.toLowerCase()).toContain("green");
    expect(result.hasPngBase64InHistory).toBe(false);
    const tools = result.items
      .filter(({ item }) => item.type === "tool" && !item.isError)
      .map(({ item }) => (item.type === "tool" ? item.name : ""));
    expect(tools).toContain("codemode");
    expect(tools).toContain("inspect_swatch");
  }),
  { timeout: 120_000, tags: ["provider:cloudflare", "provider:nanocode", "provider:anthropic", "live"] },
);
