import * as UI from "@alchemy.run/t3code/UI";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { use, useState } from "react";

class Greeting extends Context.Service<Greeting, { readonly text: string }>()("Greeting") {}
class Closed extends Data.TaggedError("Closed")<{ readonly message: string }> {}
class DeskClosed extends Data.TaggedError("DeskClosed")<{}> {}

/** Says which chat T3 Code draws it in, so a test can compare that to the page's address. */
const useWhere = ({ thread, project, draft }: UI.ChatProps) => {
  const snapshot = UI.useSnapshot();
  const title = snapshot.projects.find(({ projectId }) => projectId === project?.projectId)?.title;
  return { where: `${draft ? "Draft" : "Chat"} ${thread.threadId} in ${title}`, snapshot };
};

function WhereButton(props: UI.ChatProps) {
  const { where, snapshot } = useWhere(props);
  const [opened, setOpened] = useState(0);
  const open = UI.useAction(() =>
    Effect.flatMap(UI.Client, (t3) => t3.openPanel(props.thread, "where")),
  );
  return (
    <UI.Button
      size="sm"
      variant="ghost"
      aria-label={`${where}, opened ${opened}`}
      data-active-thread={snapshot.activeThread?.threadId ?? ""}
      onClick={() => {
        setOpened(opened + 1);
        open.run();
      }}
    >
      Where
    </UI.Button>
  );
}

// React can batch the snapshot that loses a promoted chat with the redirect that restores it.
const promotion = Stream.unwrap(Effect.map(UI.Client, (t3) => t3.changes)).pipe(
  Stream.scan(
    (): { snapshot?: UI.Snapshot; status: string } => ({ status: "watching" }),
    ({ snapshot: previous, status }, snapshot) => {
      const current = snapshot.activeThread;
      if (!previous && current) return { snapshot, status: "done" };
      // The URL can change before draft finalization. Watch until we leave that chat.
      if (previous && previous.pathname !== snapshot.pathname) {
        if (status !== "watching") return { snapshot, status: "done" };
        status = current ? `redirected ${current.threadId}` : "lost";
      }
      const active = previous?.activeThread;
      if (
        active &&
        (active.threadId !== current?.threadId || active.environmentId !== current?.environmentId)
      ) {
        status = "lost";
      }
      return { snapshot, status };
    },
  ),
  Stream.takeUntil(({ status }) => status === "lost" || status === "done"),
);

function WherePanel(props: UI.ChatProps) {
  const { where, snapshot } = useWhere(props);
  const progress = UI.useStream(promotion);
  // Don't report success while the stream is behind the rendered snapshot.
  const status =
    progress?.status === "lost" || progress?.snapshot === snapshot ? progress?.status : undefined;
  const [count, setCount] = useState(0);
  return (
    <>
      <p data-active-thread={snapshot.activeThread?.threadId ?? ""} data-promotion={status}>
        {where}
      </p>
      <UI.Button onClick={() => setCount(count + 1)}>Counted {count}</UI.Button>
    </>
  );
}

/** Works in one project and not in the other. */
function FragileHeader(props: UI.ChatProps) {
  if (useWhere(props).where.endsWith("Billing")) throw new Error("Broken on purpose");
  return null;
}

function Broken(): never {
  throw new Error("Broken on purpose");
}

const never = new Promise<never>(() => {});
/** Waits for code or data that never comes. */
const Loading = () => use(never);

const draftIn = (title: string) =>
  UI.command(`draft-${title.toLowerCase()}`, {
    label: `Draft in ${title}`,
    run: Effect.gen(function* () {
      const t3 = yield* UI.Client;
      const { projects } = yield* t3.snapshot;
      yield* t3.newThread(projects.find((project) => project.title === title)!);
    }),
  });

/** Runs for the chat on screen. */
const inChat = <E, R>(
  run: (t3: UI.Client["Service"], thread: UI.ThreadRef) => Effect.Effect<void, E, R>,
) =>
  Effect.gen(function* () {
    const t3 = yield* UI.Client;
    const { activeThread } = yield* t3.snapshot;
    if (!activeThread) return yield* new Closed({ message: "Open a chat first" });
    yield* run(t3, activeThread);
  });

export default UI.make({
  layer: Layer.succeed(Greeting, { text: "Greetings from the palette" }),
  chat: [
    UI.chatHeader("where", WhereButton),
    UI.chatHeader("fragile", FragileHeader),
    UI.chatPanel("where", { label: "Whereabouts" }, WherePanel),
    UI.chatPanel("broken", { label: "Broken panel" }, Broken),
    UI.chatPanel("loading", { label: "Loading panel" }, Loading),
  ],
  commands: [
    draftIn("Storefront"),
    draftIn("Billing"),
    UI.command("where", {
      label: "Show whereabouts",
      keywords: ["zebra"],
      icon: Broken,
      run: inChat((t3, thread) => t3.openPanel(thread, "where")),
    }),
    UI.command("broken", {
      label: "Show the broken panel",
      run: inChat((t3, thread) => t3.openPanel(thread, "broken")),
    }),
    UI.command("loading", {
      label: "Show the loading panel",
      icon: Loading,
      run: inChat((t3, thread) => t3.openPanel(thread, "loading")),
    }),
    UI.command("greet", {
      label: "Greet the agent",
      run: inChat((t3, thread) =>
        Effect.flatMap(Greeting, ({ text }) => t3.sendMessage(thread, text)),
      ),
    }),
    UI.command("closed", {
      label: "Call the desk",
      run: Effect.fail(new Closed({ message: "The desk is closed until Monday" })),
    }),
    UI.command("no-message", { label: "Knock on the desk", run: Effect.fail(new DeskClosed()) }),
  ],
});
