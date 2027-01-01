import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as HttpApiSchema from "effect/http-api/HttpApiSchema";
import * as Schema from "effect/Schema";

export const Preferences = Schema.Struct({
  /** Put in front of every task Foreman starts. */
  instructions: Schema.String,
  /** Whether the board lists chats whose work is done. */
  showDone: Schema.Boolean,
});
export type Preferences = typeof Preferences.Type;

/** Only what changes, so a page with old values can't write them back. */
export const PreferencesChange = Schema.Struct({
  instructions: Schema.optionalKey(Schema.String),
  showDone: Schema.optionalKey(Schema.Boolean),
});
export type PreferencesChange = typeof PreferencesChange.Type;

export const defaults: Preferences = { instructions: "", showDone: true };

/** What each agent last said about its work and when, by the id of its chat. */
export const Reports = Schema.Record(
  Schema.String,
  Schema.Struct({ text: Schema.String, at: Schema.String }),
);
export type Reports = typeof Reports.Type;

// A snapshot is always a record. A delta is a pair of changed reports and removed chat ids.
const ReportDelta = Schema.Tuple([Reports, Schema.Array(Schema.String)]);
export type ReportDelta = typeof ReportDelta.Type;
export const isReportDelta = (event: Reports | ReportDelta): event is ReportDelta =>
  Array.isArray(event);

// Each connection numbers its snapshots, deltas and idle checkpoints from zero.
const ReportFrame = Schema.Tuple([Schema.Union([Reports, ReportDelta, Schema.Null]), Schema.Int]);
export const isReportFrame = (
  event: Reports | typeof ReportFrame.Type,
): event is typeof ReportFrame.Type => Array.isArray(event);

export class TaskRefused extends Schema.TaggedError<TaskRefused>()(
  "TaskRefused",
  { message: Schema.String },
  { httpApiStatus: 409 },
) {}

/** The browser's sign-in may look at T3 Code, but not start anything in it. */
export class ReadOnly extends Schema.TaggedError<ReadOnly>()(
  "ReadOnly",
  { message: Schema.String },
  { httpApiStatus: 403 },
) {}

/** What the board asks of the server program. Both sides are typed from here. */
export const Api = HttpApi.make("Foreman").add(
  HttpApiGroup.make("foreman", { topLevel: true }).add(
    HttpApiEndpoint.get("preferences", "/preferences", { success: Preferences }),
    HttpApiEndpoint.patch("changePreferences", "/preferences", {
      payload: PreferencesChange,
      success: Preferences,
      error: ReadOnly,
    }),
    HttpApiEndpoint.get("reports", "/reports", {
      query: { sequenced: Schema.optionalKey(Schema.Literal("1")) },
      success: HttpApiSchema.StreamSse({
        data: Schema.Union([Reports, ReportFrame]),
        keepAlive: "20 seconds",
      }),
    }),
    HttpApiEndpoint.post("startTask", "/tasks", {
      payload: Schema.Struct({ projectId: Schema.String, task: Schema.String }),
      success: Schema.Struct({ threadId: Schema.String }),
      error: [ReadOnly, TaskRefused],
    }),
  ),
);
