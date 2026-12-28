import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import { transformSync } from "esbuild";

interface Snapshot {
  pathname: string;
  threads: ReadonlyArray<{ title: string; unread: boolean }>;
}

interface Host {
  getSnapshot(): Snapshot;
  subscribe(listener: () => void): () => void;
}

// The overlay only builds inside a T3 checkout, so run it with its imports replaced.
const source = fs.readFileSync(
  new URL("../../upstream/overlay/src/alchemy/host.tsx", import.meta.url),
  "utf8",
);
const { code: script } = transformSync(source, { loader: "tsx", format: "cjs" });

const load = () => {
  const state = {
    source: {
      ready: true,
      projects: [],
      threads: [{ id: "t", environmentId: "e", projectId: "p", title: "first" }],
      delegated: [],
      presentations: new Map(),
      primary: null,
    },
    ui: { threadLastVisitedAtById: {} as Record<string, string> },
    wakeAt: null as string | null,
    projections: 0,
    router: {
      state: { location: { pathname: "/" }, matches: [] },
      subscribe: () => () => {},
    },
  };
  let host: Host | undefined;
  const stubs = {
    Atom: {
      make: () => ({ pipe: () => ({}) }),
      withLabel: () => {},
    },
    appAtomRegistry: {
      get: () => state.source,
      subscribe: (_: unknown, listener: () => void) => {
        listener();
        return () => {};
      },
    },
    useUiStateStore: { getState: () => state.ui, subscribe: () => () => {} },
    useComposerDraftStore: { getState: () => ({}), subscribe: () => () => {} },
    partitionThreadList: ({ threads }: { threads: typeof state.source.threads }) => {
      state.projections++;
      return {
        pinnedThreads: [],
        workingThreads: [],
        activeThreads: threads,
        snoozedThreads: [],
        settledThreads: [],
        nextSnoozeWakeAt: state.wakeAt,
      };
    },
    scopeThreadRef: () => ({}),
    scopeProjectRef: () => ({}),
    scopedThreadKey: () => "e:t",
    scopedProjectKey: () => "e:p",
    resolveThreadLastVisitedAt: (_: unknown, visited: string | undefined) => visited,
    resolveThreadListRowStatus: () => "ready",
    hasUnseenCompletion: (thread: { lastVisitedAt?: string }) => !thread.lastVisitedAt,
    isAppModalPage: () => false,
    resolveThreadRouteTarget: () => null,
    APP_VERSION: "test",
    alchemy: { app: {} },
    forgetAlchemyPanels: () => {},
    connectHost: (connected: { host: Host }) => {
      host = connected.host;
    },
  };
  const overlay = { exports: {} };
  new Function("module", "require", script)(overlay, () => stubs);
  const { connectAlchemyHost } = overlay.exports as {
    connectAlchemyHost: (router: typeof state.router) => void;
  };
  connectAlchemyHost(state.router);
  return { state, host: host! };
};

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

test("reads before the first subscription share one projection", async () => {
  const { state, host } = load();
  const first = host.getSnapshot();
  assert.equal(host.getSnapshot(), first);
  assert.equal(host.getSnapshot(), first);
  assert.equal(state.projections, 1);

  await turn();
  assert.equal(host.getSnapshot(), first);
  assert.equal(state.projections, 2);
});

test("an unsubscribed read sees every change in the same turn", () => {
  const { state, host } = load();
  host.getSnapshot();

  state.router.state.location.pathname = "/settings";
  assert.equal(host.getSnapshot().pathname, "/settings");
  assert.equal(state.projections, 1);

  state.ui = { threadLastVisitedAtById: { "e:t": "now" } };
  assert.equal(host.getSnapshot().threads[0]!.unread, false);

  state.source = { ...state.source, threads: [{ ...state.source.threads[0]!, title: "second" }] };
  assert.equal(host.getSnapshot().threads[0]!.title, "second");
  assert.equal(state.projections, 3);
});

test("a snooze that ends, or a clock set back, projects again", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000 });
  const { state, host } = load();
  state.wakeAt = new Date(2_000).toISOString();
  host.getSnapshot();
  t.mock.timers.setTime(2_000);
  host.getSnapshot();
  assert.equal(state.projections, 2);
  t.mock.timers.setTime(500);
  host.getSnapshot();
  assert.equal(state.projections, 3);
});

test("subscribing after the initial reads refreshes the rows, then stops with the last one", async () => {
  const { state, host } = load();
  host.getSnapshot();
  const stop = host.subscribe(() => {});
  await turn();
  assert.equal(state.projections, 2);
  await turn();
  host.getSnapshot();
  assert.equal(state.projections, 2);

  stop();
  host.getSnapshot();
  assert.equal(state.projections, 3);
});
