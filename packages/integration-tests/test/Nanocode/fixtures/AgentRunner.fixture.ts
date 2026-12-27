import assert from "node:assert/strict";
import { registerHooks } from "node:module";

const settings = {
  process: { name: "notes", actorKeys: ["user"], externalSandbox: true },
  models: ["first", "second"],
  deleteSessions: true,
};
registerHooks({
  resolve(id, context, next) {
    if (id === "cloudflare:workers")
      return {
        shortCircuit: true,
        url: `data:text/javascript,export class WorkerEntrypoint {} export const env = { SETTINGS: JSON.stringify(${JSON.stringify(settings)}) }`,
      };
    // No SDK code should run while the declaration is unavailable.
    if (id === "nanocode-ts/cloudflare")
      return {
        shortCircuit: true,
        url: "data:text/javascript,export const Cas = {}, Forward = {}, Gateway = {}, Split = {}",
      };
    return next(id, context);
  },
});
const { default: runner } = await import("@alchemy.run/nanocode/Cloudflare/AgentRunner");
let declarations = 0;
let started = true;
const actions: string[] = [];
const bindings = {
  TOKEN: "token",
  TOOLS: {
    async fetch(request: Request) {
      assert.equal(request.url, "https://tools/declaration");
      declarations++;
      return new Response(null, { status: 503 });
    },
  },
  SESSIONS: {
    getByName(key: string) {
      assert.equal(key, JSON.stringify(["owner", "notes/a"]));
      return {
        alchemyActor: async () => (started ? { user: "a" } : undefined),
        alchemySessionId: async () => "id",
        async alchemyState({ op }: { op: string }) {
          actions.push(op);
          return op === "model" ? "first" : "value";
        },
      };
    },
  },
};
function send(path: string, init?: RequestInit) {
  const request = new Request("https://runner/sessions/notes%2Fa" + path, {
    headers: { authorization: "Bearer token" },
    ...init,
  });
  return runner.fetch(
    request,
    bindings as unknown as Parameters<typeof runner.fetch>[1],
    {} as Parameters<typeof runner.fetch>[2],
  );
}

const post = (action: object) => send("/alchemy", { method: "POST", body: JSON.stringify(action) });

assert.equal((await send("/alchemy", { headers: { authorization: "Bearer wrong" } })).status, 401);
started = false;
assert.equal((await send("/alchemy?exists")).status, 412);
started = true;
assert.deepEqual(await (await send("/alchemy")).json(), { result: "first" });
assert.deepEqual(await (await send("/alchemy?exists")).json(), { exists: true });
assert.deepEqual(await (await post({ op: "model" })).json(), { result: "first" });
assert.deepEqual(await (await post({ op: "get", name: "key" })).json(), { result: "value" });
assert.equal(declarations, 0);

const unavailable = /Cannot load Nanocode process declaration/;
for (const action of [
  { op: "select", model: "first" },
  { op: "change", model: "second" },
  { op: "put", name: "key", value: "1" },
  { op: "swap", name: "key", value: "2" },
]) {
  await assert.rejects(post(action), unavailable);
}
await assert.rejects(send("/alchemy?history"), unavailable);
await assert.rejects(send("", { method: "DELETE" }), unavailable);
assert.equal(declarations, 6);
assert.deepEqual(actions, ["model", "model", "get"]);
