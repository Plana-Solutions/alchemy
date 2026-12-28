import * as UI from "@alchemy.run/t3code/UI";
import * as Effect from "effect/Effect";
import { Component, memo, useMemo, useState } from "react";
import { defaults } from "./Api.ts";
import { askForUpdate } from "./Chat.tsx";
import { Desk } from "./Desk.ts";
import "./board.css";

const columns = [
  { title: "Needs you", statuses: ["needs-input", "failed", "limited"] },
  { title: "Working", statuses: ["working", "waiting", "reconnecting", "offline"] },
  { title: "Done", statuses: ["idle"] },
] as const satisfies ReadonlyArray<{ title: string; statuses: ReadonlyArray<UI.ThreadStatus> }>;

const boardPath = (project?: UI.Project) => UI.pagePath("board", project?.projectId);
const inColumn =
  (statuses: ReadonlyArray<UI.ThreadStatus>) => (thread: Pick<UI.Thread, "status">) =>
    statuses.includes(thread.status);
const needsYou = inColumn(columns[0].statuses);

const useNavigate = () =>
  UI.useAction((href: string) => Effect.flatMap(UI.Client, (t3) => t3.navigate(href)));

/** The board and each project, with how many chats wait for a person. */
export function BoardNavigation() {
  const { projects, threads, pathname } = UI.useSnapshot();
  const navigate = useNavigate();
  const waiting = threads.filter(needsYou);
  return (
    <UI.SidebarSection title="Boards">
      <UI.SidebarItem
        active={pathname === boardPath()}
        badge={waiting.length || undefined}
        onClick={() => navigate.run(boardPath())}
      >
        All work
      </UI.SidebarItem>
      {projects
        .filter((project) => !project.archived)
        .map((project) => (
          <UI.SidebarItem
            key={project.key}
            active={pathname === boardPath(project)}
            badge={waiting.filter((t) => t.projectKey === project.key).length || undefined}
            onClick={() => navigate.run(boardPath(project))}
          >
            {project.title}
          </UI.SidebarItem>
        ))}
    </UI.SidebarSection>
  );
}

function Card({
  thread,
  project,
  report,
}: {
  thread: UI.ThreadRef & Pick<UI.Thread, "title" | "status">;
  project: Pick<UI.Project, "title"> | undefined;
  report: string | undefined;
}) {
  const open = UI.useAction(() => Effect.flatMap(UI.Client, (t3) => t3.openThread(thread)));
  const ask = UI.useAction(() => askForUpdate(thread));
  return (
    <li className="foreman-card">
      <button type="button" className="foreman-card-title" onClick={() => open.run()}>
        {thread.title}
      </button>
      <span className="foreman-muted">{project?.title}</span>
      {report && <p className="foreman-card-report">{report}</p>}
      {/* A message would answer an agent that waits for a decision. */}
      {!needsYou(thread) && (
        <UI.Button size="sm" variant="outline" disabled={ask.pending} onClick={() => ask.run()}>
          Ask for an update
        </UI.Button>
      )}
      {ask.error && (
        <p role="alert" className="foreman-alert">
          {ask.error.message}
        </p>
      )}
    </li>
  );
}

interface CardListProps {
  threads: ReadonlyArray<UI.Thread>;
  projects: ReadonlyArray<UI.Project>;
  texts: ReadonlyArray<string | undefined>;
}

// The host rebuilds both arrays even when only unread flags or timestamps changed.
const sameRow = (a: UI.Thread | undefined, b: UI.Thread) =>
  a === b ||
  (a !== undefined &&
    a.key === b.key &&
    a.threadId === b.threadId &&
    a.environmentId === b.environmentId &&
    a.title === b.title &&
    a.status === b.status &&
    a.projectKey === b.projectKey);

const sameProjects = (a: ReadonlyArray<UI.Project>, b: ReadonlyArray<UI.Project>) =>
  a === b ||
  (a.length === b.length && a.every((p, i) => p.key === b[i].key && p.title === b[i].title));

// Keep the flat keyed list so moving a chat within a column preserves its actions.
function renderCards(
  props: CardListProps,
  previous?: { props: CardListProps; cards: ReturnType<typeof Card>[] },
) {
  const { threads, projects, texts } = props;
  const reusable =
    previous && sameProjects(previous.props.projects, projects) ? previous : undefined;
  const cards = threads.map((thread, index) => {
    if (
      reusable &&
      reusable.props.texts[index] === texts[index] &&
      sameRow(reusable.props.threads[index], thread)
    ) {
      return reusable.cards[index];
    }
    return (
      <Card
        key={thread.key}
        thread={thread}
        project={projects.find((p) => p.key === thread.projectKey)}
        report={texts[index]}
      />
    );
  });
  return { props, cards };
}

// A report snapshot can change only timestamps or chats outside this column.
const CardList = memo<new (props: CardListProps) => Component<CardListProps>>(
  class CardList extends Component<CardListProps, ReturnType<typeof renderCards>> {
    state = renderCards(this.props);

    // Derive the next list before render so a changed column needs only one pass.
    static getDerivedStateFromProps(props: CardListProps, list: ReturnType<typeof renderCards>) {
      return list.props === props ? null : renderCards(props, list);
    }

    render() {
      return <ul>{this.state.cards}</ul>;
    }
  },
  (prev, next) =>
    prev.threads === next.threads &&
    prev.projects === next.projects &&
    prev.texts.every((text, index) => text === next.texts[index]),
);

/** Every chat by what it needs, or one project's when the address names it. */
export const Board = Effect.gen(function* () {
  const desk = yield* Desk;
  return function Board({ path }: { readonly path: string }) {
    const { ready, projects, threads, connections } = UI.useSnapshot();
    const { showDone } = UI.useStream(desk.preferences) ?? defaults;
    const reports = UI.useStream(desk.reports);
    const project = projects.find((p) => p.projectId === path);
    // Foreman's server starts tasks in its own T3 Code, not in others a person has connected.
    const own = connections.some((c) => c.primary && c.environmentId === project?.environmentId);
    const lists = useMemo(() => {
      const shown = threads.filter((t) => path === "" || t.projectId === path);
      return columns
        .filter(({ title }) => showDone || title !== "Done")
        .map(({ title, statuses }) => ({ title, threads: shown.filter(inColumn(statuses)) }));
    }, [threads, path, showDone]);
    return (
      <UI.Page title={project ? `${project.title} board` : "All work"}>
        {project && own && <NewTask project={project} />}
        {!ready && <p className="foreman-muted">Loading your chats…</p>}
        <div className="foreman-board">
          {lists.map(({ title, threads }) => (
            <section key={title} aria-label={title}>
              <h2>{title}</h2>
              <CardList
                threads={threads}
                projects={projects}
                texts={threads.map((thread) => reports?.[thread.threadId]?.text)}
              />
            </section>
          ))}
        </div>
      </UI.Page>
    );
  };

  function NewTask({ project }: { project: UI.Project }) {
    const [task, setTask] = useState("");
    const start = UI.useAction((task: string) => desk.startTask(project, task));
    return (
      <>
        <form
          className="foreman-task"
          onSubmit={(event) => {
            event.preventDefault();
            start.run(task.trim());
          }}
        >
          <UI.Input
            aria-label="New task"
            placeholder={`What should happen in ${project.title}?`}
            value={task}
            onValueChange={setTask}
          />
          <UI.Button type="submit" disabled={start.pending || task.trim() === ""}>
            Start task
          </UI.Button>
        </form>
        {start.error && (
          <p role="alert" className="foreman-alert">
            {start.error.message}
          </p>
        )}
      </>
    );
  }
});
