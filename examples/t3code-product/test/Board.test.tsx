import { expect, mock, test } from "bun:test";
import { createRequire } from "node:module";
import * as UI from "@alchemy.run/t3code/UI";
import * as Effect from "effect/Effect";
import type { ReactNode } from "react";
import { defaults, type Preferences, type Reports } from "../src/Api.ts";
import { Desk } from "../src/Desk.ts";

// The package has React's renderer. Foreman itself gets T3 Code's.
const { renderToStaticMarkup } = createRequire(
  new URL("../../../packages/t3code/package.json", import.meta.url),
)("react-dom/server") as { renderToStaticMarkup: (node: ReactNode) => string };

let snapshot: UI.Snapshot;
const Box = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
// There is no T3 Code around the components here, so its state and controls are the test's.
const real = { ...UI };
void mock.module("@alchemy.run/t3code/UI", () => ({
  ...real,
  useSnapshot: () => snapshot,
  // The desk below has plain values for its streams.
  useStream: (value: unknown) => value,
  Page: ({ title, children }: { title: string; children?: ReactNode }) => (
    <main title={title}>{children}</main>
  ),
  SidebarSection: Box,
  SidebarItem: ({
    badge,
    active,
    children,
  }: {
    badge?: number;
    active: boolean;
    children: string;
  }) => <a>{`${children}|${badge ?? "-"}|${active}`}</a>,
  Button: ({ children }: { children?: ReactNode }) => <button type="button">{children}</button>,
  Input: () => <input />,
}));
const { Board, BoardNavigation } = await import("../src/Board.tsx");
const { Report } = await import("../src/Chat.tsx");

const project = (key: string, title: string, archived = false) => ({
  key,
  environmentId: "here",
  projectId: `id-${key}`,
  title,
  archived,
});
const thread = (threadId: string, projectKey: string, status: UI.ThreadStatus) => ({
  key: `here:${threadId}`,
  environmentId: "here",
  threadId,
  projectKey,
  projectId: `id-${projectKey}`,
  title: `Chat ${threadId}`,
  status,
});
const show = (pathname = "/x/board") => {
  snapshot = {
    ready: true,
    pathname,
    connections: [{ environmentId: "here", primary: true }],
    projects: [project("p1", "Same name"), project("p2", "Same name"), project("p3", "Old", true)],
    threads: [
      thread("asks", "p1", "needs-input"),
      thread("broke", "p1", "failed"),
      thread("works", "p2", "working"),
      thread("done", "p2", "idle"),
      thread("archived", "p3", "limited"),
    ],
  } as unknown as UI.Snapshot;
};

const board = (
  path: string,
  preferences: Preferences | "checking" | "unavailable" = defaults,
  reports: Reports = {},
) => {
  const desk = {
    preferences,
    reports,
    checkPreferences: Effect.void,
  } as unknown as Desk["Service"];
  const Page = Effect.runSync(Effect.provideService(Board, Desk, desk));
  return renderToStaticMarkup(<Page path={path} />);
};
/** What the panel beside the chat "works" first draws, before its stream has a value. */
const panel = (current: Reports | undefined) => {
  const desk = { reports: undefined, currentReports: () => current } as unknown as Desk["Service"];
  const Panel = Effect.runSync(Effect.provideService(Report, Desk, desk));
  const props: UI.ChatProps = {
    thread: { environmentId: "here", threadId: "works" },
    project: null,
    draft: false,
  };
  return renderToStaticMarkup(<Panel {...props} />);
};
/** The chats in each column, in order. */
const columns = (html: string) =>
  Object.fromEntries(
    [...html.matchAll(/<section aria-label="([^"]+)">(.*?)<\/section>/gs)].map(
      ([, title, body]) => [title, [...body!.matchAll(/Chat (\w+)/g)].map(([, id]) => id)],
    ),
  );

test("counts who waits by project, also with equal names, and leaves out archived projects", () => {
  show("/x/board/id-p2");
  const html = renderToStaticMarkup(<BoardNavigation />);
  expect([...html.matchAll(/<a>(.*?)<\/a>/g)].map(([, item]) => item)).toEqual([
    "All work|3|false",
    "Same name|2|false",
    "Same name|-|true",
  ]);
});

test("sorts the chats of one project or of all", () => {
  show();
  expect(columns(board(""))).toEqual({
    "Needs you": ["asks", "broke", "archived"],
    Working: ["works"],
    Done: ["done"],
  });
  expect(columns(board("id-p2"))).toEqual({ "Needs you": [], Working: ["works"], Done: ["done"] });
  expect(columns(board("", { ...defaults, showDone: false }))).not.toHaveProperty("Done");
});

test("a card has its project and report, and a button unless the agent waits", () => {
  show();
  const html = board("", defaults, { works: { text: "Framing is up", at: "" } });
  const cards = html.split('<li class="foreman-card">').slice(1);
  const card = (id: string) => cards.find((text) => text.includes(`Chat ${id}`))!;
  expect(card("works")).toContain("Same name");
  expect(card("works")).toContain("Framing is up");
  expect(card("works")).toContain("Ask for an update");
  expect(card("asks")).not.toContain("Ask for an update");
  expect(card("asks")).not.toContain("Framing is up");
  expect(card("archived")).toContain("Old");
});

test("a report panel tells loading from nothing reported", () => {
  expect(panel(undefined)).toContain("Loading reports");
  expect(panel(undefined)).not.toContain("reported anything");
  expect(panel({})).toContain("reported anything yet");
  expect(panel({})).not.toContain("Loading reports");
  expect(panel({ works: { text: "Framing is up", at: "" } })).toContain("Framing is up");
});

test("hides finished work while it isn't known whether to show it", () => {
  show();
  expect(columns(board("", "checking"))).not.toHaveProperty("Done");
  expect(board("", "checking")).toContain("Checking saved settings");
  expect(columns(board("", "unavailable"))).not.toHaveProperty("Done");
  expect(board("", "unavailable")).toContain("Try again");
});
