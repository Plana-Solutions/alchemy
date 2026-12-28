import assert from "node:assert/strict";
import { registerHooks } from "node:module";

const childSeq = 4_398_046_511_105;

registerHooks({
  resolve(id, context, next) {
    const source =
      id === "cloudflare:workers"
        ? 'export class WorkerEntrypoint {} export const env = { SETTINGS: "{}" }'
        : id === "nanocode-ts/cloudflare"
          ? `export const Cas = {}, Forward = {}, Gateway = {}, Split = {
              create: ({ authenticate }) => ({
                async fetch(req, env) {
                  await authenticate(req, env);
                  return env.page(req);
                }
              })
            }`
          : undefined;
    return source
      ? { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(source) }
      : next(id, context);
  },
});
const { default: runner } = await import("@alchemy.run/nanocode/Cloudflare/AgentRunner");
const pages: number[][] = [];
let last = 0;
const bindings = {
  TOKEN: "token",
  page(request: Request) {
    const after = Number(new URL(request.url).searchParams.get("after"));
    const seqs = after === 0 ? [1, 2] : after === 2 ? [3, childSeq] : [childSeq];
    return Response.json({
      events: seqs.map((seq) => ({ seq })),
      next_cursor: seqs.at(-1),
      has_more: true,
    });
  },
  SESSIONS: {
    getByName: () => ({
      alchemyIndex(page?: { events: { seq: number }[]; history?: unknown }) {
        if (page) {
          pages.push(page.events.map(({ seq }) => seq));
          last = page.events.at(-1)?.seq ?? last;
        }
        return {
          head: { cursor: last, generation: "one" },
          snapshot: page?.history ? { entries: [], checkpoint: { cursor: last } } : undefined,
        };
      },
    }),
  },
};
for (let i = 0; i < 2; i++) {
  const response = await runner.fetch(
    new Request("https://runner/sessions/one/alchemy?history=1", {
      headers: { authorization: "Bearer token" },
    }),
    bindings as unknown as Parameters<typeof runner.fetch>[1],
    {} as Parameters<typeof runner.fetch>[2],
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { entries: [], checkpoint: { cursor: 3 } });
}
assert.deepEqual(pages, [[1, 2], [3], []]);
