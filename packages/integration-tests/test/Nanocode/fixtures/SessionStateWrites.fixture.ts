import assert from "node:assert/strict";
import { registerHooks } from "node:module";

const modules = new Map([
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

const values = new Map<string, string>();
const reads: string[] = [];
const writes: [string, string][] = [];
const tx = {
  async get(key: string) {
    reads.push(key);
    return values.get(key);
  },
  async put(key: string, value: string) {
    writes.push([key, value]);
    values.set(key, value);
  },
};
let transactions = 0;
const storage = {
  transaction(run: (transaction: typeof tx) => Promise<unknown>) {
    transactions++;
    return run(tx);
  },
};
const session = new AgentSession(
  ...([{ storage }, {}] as unknown as ConstructorParameters<typeof AgentSession>),
);
const state = session.alchemyState.bind(session);
const name = "settings/theme";
const key = "alchemy:state:" + name;
const model = "alchemy:model";
values.set(key, "0");
assert.equal(await state({ op: "select", model: "first" }), "first");
assert.deepEqual(reads.splice(0), [model]);
assert.deepEqual(writes.splice(0), [[model, "first"]]);

assert.equal(await state({ op: "put", name, value: "1" }), true);
assert.equal(await state({ op: "change", model: "second" }), "second");
assert.equal(transactions, 3);
assert.deepEqual(reads, []);
assert.deepEqual(writes.splice(0), [
  [key, "1"],
  [model, "second"],
]);

assert.equal(await state({ op: "select", model: "first" }), "second");
assert.equal(await state({ op: "model" }), "second");
assert.equal(await state({ op: "swap", name, expected: "0", value: "2" }), false);
assert.equal(await state({ op: "swap", name, expected: "1", value: "3" }), true);
assert.equal(await state({ op: "get", name }), "3");
assert.equal(transactions, 8);
assert.deepEqual(reads, [model, model, key, key, key]);
assert.deepEqual(writes, [[key, "3"]]);
