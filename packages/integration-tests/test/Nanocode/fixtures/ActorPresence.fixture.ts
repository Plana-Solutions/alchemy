import assert from "node:assert/strict";
import { registerHooks } from "node:module";

const settings = { process: { name: "notes", actorKeys: ["user"] }, models: ["first"] };
const modules = new Map([
  [
    "cloudflare:workers",
    `export class WorkerEntrypoint {} export const env = { SETTINGS: JSON.stringify(${JSON.stringify(settings)}) }`,
  ],
  [
    "nanocode-ts/cloudflare",
    "export const Cas = {}, Forward = {}, Gateway = {}, Split = { create: () => ({}) }",
  ],
  ["nanocode-ts/cloudflare/objects", "export const create = () => ({ AgentSession: class {} })"],
  ["nanocode-ts/plans/cloudflare", "export class PlanVault {}"],
]);
registerHooks({
  resolve(id, context, next) {
    const source = modules.get(id);
    return source
      ? { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(source) }
      : next(id, context);
  },
});
const { AgentSession } = await import("@alchemy.run/nanocode/Cloudflare/SessionObjects");
const { default: runner } = await import("@alchemy.run/nanocode/Cloudflare/AgentRunner");

const actor = { user: { name: "ada", groups: ["notes", "admin"] } };
let stored: string | undefined = JSON.stringify(actor);
const storage = {
  async get(key: string) {
    assert.equal(key, "alchemy:actor");
    return stored;
  },
};
const session = new AgentSession(
  ...([{ storage }, {}] as unknown as ConstructorParameters<typeof AgentSession>),
);
const replies: unknown[] = [];
let models = 0;
const bindings = {
  TOKEN: "token",
  TOOLS: { fetch: async () => Response.json({}) },
  SESSIONS: {
    getByName(key: string) {
      assert.equal(key, JSON.stringify(["owner", "notes/a"]));
      return {
        async alchemyActor(...args: Parameters<typeof session.alchemyActor>) {
          const reply = await session.alchemyActor(...args);
          replies.push(reply);
          return structuredClone(reply);
        },
        async alchemyState() {
          models++;
          return "first";
        },
      };
    },
  },
};
const read = () =>
  runner.fetch(
    new Request("https://runner/sessions/notes%2Fa/alchemy", {
      headers: { authorization: "Bearer token" },
    }),
    bindings as unknown as Parameters<typeof runner.fetch>[1],
    {} as Parameters<typeof runner.fetch>[2],
  );

assert.deepEqual(await (await read()).json(), { result: "first" });
assert.deepEqual(replies, [{}]);
assert.deepEqual(await session.alchemyActor(), actor);
for (stored of [undefined, "null", "false", "0", '""']) {
  assert.equal((await read()).status, 412);
}
stored = "{";
await assert.rejects(read(), SyntaxError);
assert.equal(models, 1);
