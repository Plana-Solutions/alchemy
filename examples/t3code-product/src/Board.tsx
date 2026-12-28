import * as UI from "@alchemy.run/t3code/UI";
import * as Effect from "effect/Effect";
import { memo, useMemo, useState } from "react";
import { askForUpdate } from "./Chat.tsx";
import { Desk } from "./Desk.ts";
import { RetryPreferences } from "./TaskSettings.tsx";
import "./board.css";

const columns = [
  { title: "Needs you", statuses: ["needs-input", "failed", "limited"] },
  { title: "Working", statuses: ["working", "waiting", "reconnecting", "offline"] },
  { title: "Done", statuses: ["idle"] },
] as const satisfies ReadonlyArray<{ title: string; statuses: ReadonlyArray<UI.ThreadStatus> }>;

const boardPath = (project?: UI.Project) => UI.pagePath("board", project?.projectId);
const inColumn = (statuses: ReadonlyArray<UI.ThreadStatus>) => (thread: UI.Thread) =>
  statuses.includes(thread.status);
const needsYou = inColumn(columns[0].statuses);

const useNavigate = () =>
  UI.useAction((href: string) => Effect.flatMap(UI.Client, (t3) => t3.navigate(href)));

// T3 Code makes new projects and threads for every change to one of them, so what
// is drawn for each takes plain values: React then skips all that stayed the same.
const BoardLink = memo(function BoardLink({
  title,
  href,
  active,
  waiting,
}: {
  title: string;
  href: string;
  active: boolean;
  waiting: number | undefined;
}) {
  const navigate = useNavigate();
  return (
    <UI.SidebarItem active={active} badge={waiting} onClick={() => navigate.run(href)}>
      {title}
    </UI.SidebarItem>
  );
});

/** The board and each project, with how many chats wait for a person. */
export function BoardNavigation() {
  const { projects, threads, pathname } = UI.useSnapshot();
  const waiting = threads.filter(needsYou);
  const byProject = new Map<string, number>();
  for (const { projectKey } of waiting) {
    byProject.set(projectKey, (byProject.get(projectKey) ?? 0) + 1);
  }
  return (
    <UI.SidebarSection title="Boards">
      <BoardLink
        title="All work"
        href={boardPath()}
        active={pathname === boardPath()}
        waiting={waiting.length || undefined}
      />
      {projects
        .filter((project) => !project.archived)
        .map((project) => (
          <BoardLink
            key={project.key}
            title={project.title}
            href={boardPath(project)}
            active={pathname === boardPath(project)}
            waiting={byProject.get(project.key)}
          />
        ))}
    </UI.SidebarSection>
  );
}

const Card = memo(function Card({
  environmentId,
  threadId,
  title,
  projectTitle,
  canAsk,
  report,
}: UI.ThreadRef & {
  title: string;
  projectTitle: string | undefined;
  canAsk: boolean;
  report: string | undefined;
}) {
  const thread = { environmentId, threadId };
  const open = UI.useAction(() => Effect.flatMap(UI.Client, (t3) => t3.openThread(thread)));
  const ask = UI.useAction(() => askForUpdate(thread));
  return (
    <li className="foreman-card">
      <button type="button" className="foreman-card-title" onClick={() => open.run()}>
        {title}
      </button>
      <span className="foreman-muted">{projectTitle}</span>
      {report && <p className="foreman-card-report">{report}</p>}
      {/* A message would answer an agent that waits for a decision. */}
      {canAsk && (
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
});

/** Every chat by what it needs, or one project's when the address names it. */
export const Board = Effect.gen(function* () {
  const desk = yield* Desk;
  return function Board({ path }: { readonly path: string }) {
    const { ready, projects, threads, connections } = UI.useSnapshot();
    const saved = UI.useStream(desk.preferences) ?? desk.currentPreferences();
    const showDone = typeof saved !== "string" && saved.showDone;
    const reports = UI.useStream(desk.reports);
    const project = projects.find((p) => p.projectId === path);
    // Foreman's server starts tasks in its own T3 Code, not in others a person has connected.
    const own = connections.some((c) => c.primary && c.environmentId === project?.environmentId);
    const titles = useMemo(() => new Map(projects.map((p) => [p.key, p.title])), [projects]);
    // A report changes neither the chats nor their columns.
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
        {saved === "checking" && <p role="status">Checking saved settings…</p>}
        {saved === "unavailable" && <RetryPreferences desk={desk} board />}
        <div className="foreman-board">
          {lists.map(({ title, threads }) => (
            <section key={title} aria-label={title}>
              <h2>{title}</h2>
              <ul>
                {threads.map((thread) => (
                  <Card
                    key={thread.key}
                    environmentId={thread.environmentId}
                    threadId={thread.threadId}
                    title={thread.title}
                    projectTitle={titles.get(thread.projectKey)}
                    canAsk={!needsYou(thread)}
                    report={reports?.[thread.threadId]?.text}
                  />
                ))}
              </ul>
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
