import * as UI from "@alchemy.run/t3code/UI";
import * as Effect from "effect/Effect";
import { useState } from "react";
import type { PreferencesChange } from "./Api.ts";
import { Desk } from "./Desk.ts";

export function RetryPreferences({ desk, board }: { desk: typeof Desk.Service; board?: boolean }) {
  const check = UI.useAction(() => desk.checkPreferences);
  return (
    <>
      {check.pending ? (
        <p role="status">Checking saved settings…</p>
      ) : (
        <p role="alert" className="foreman-alert">
          Couldn't verify saved settings.{board && " Finished work is hidden."}
        </p>
      )}
      <UI.Button type="button" size="sm" disabled={check.pending} onClick={() => check.run()}>
        Try again
      </UI.Button>
    </>
  );
}

export const TaskSettings = Effect.gen(function* () {
  const desk = yield* Desk;
  return function TaskSettings() {
    const saved = UI.useStream(desk.preferences) ?? desk.currentPreferences();
    const [draft, setDraft] = useState<string>();
    const save = UI.useAction((change: PreferencesChange) => desk.change(change));
    if (typeof saved === "string") {
      return (
        <UI.SettingsSection title="Tasks">
          {saved === "checking" ? (
            <p role="status">Checking saved settings…</p>
          ) : (
            <RetryPreferences desk={desk} />
          )}
        </UI.SettingsSection>
      );
    }
    const instructions = draft ?? saved.instructions;
    return (
      <UI.SettingsSection title="Tasks">
        <UI.SettingsRow
          title="Standing instructions"
          description="Put in front of every task you start from a board."
          control={
            <form
              className="foreman-task foreman-setting"
              onSubmit={(event) => {
                event.preventDefault();
                save.run({ instructions });
              }}
            >
              <UI.Input
                aria-label="Standing instructions"
                value={instructions}
                onValueChange={setDraft}
              />
              <UI.Button
                type="submit"
                size="sm"
                disabled={save.pending || instructions === saved.instructions}
              >
                Save
              </UI.Button>
            </form>
          }
        />
        <UI.SettingsRow
          title="Show finished work"
          description="List chats whose agent is done on the boards."
          control={
            <UI.Switch
              aria-label="Show finished work"
              checked={saved.showDone}
              onCheckedChange={(showDone) => save.run({ showDone })}
            />
          }
        />
        {save.error && (
          <p role="alert" className="foreman-alert">
            Couldn't save: {save.error.message}
          </p>
        )}
      </UI.SettingsSection>
    );
  };
});
