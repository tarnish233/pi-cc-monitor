/** JSON-visible observation-only tool contracts. No compatibility command fields. */
import { Type, type Static } from "typebox";
import { ObservationSourceSchema, stringEnum } from "./observation-source.ts";
import { MAX_WATCHES } from "./watches.ts";
import { MONITOR_TIMEOUTS } from "./prompts.ts";

export const WatchSchema = Type.Object({
	id: Type.String(), text: Type.String(),
	stream: Type.Optional(stringEnum(["stdout", "stderr", "both"])),
	once: Type.Optional(Type.Boolean()),
	notify: Type.Optional(stringEnum(["turn", "context"], "Watch string, not an object; <= notify.output.")),
}, { additionalProperties: false });
export const WatchStateSchema = Type.Object({ ...WatchSchema.properties, fired: Type.Boolean() });
export const JobSnapshotSchema = Type.Object({
	jobId: Type.String(), runId: Type.String(), runner: Type.Object({ name: Type.String(), id: Type.String() }),
	manifestPath: Type.String(), statusPath: Type.String(), host: Type.Optional(Type.String()),
	stdoutPath: Type.Optional(Type.String()), stderrPath: Type.Optional(Type.String()), createdAt: Type.Number(),
	state: Type.Union([Type.Literal("unknown"), Type.Literal("queued"), Type.Literal("running"), Type.Literal("succeeded"), Type.Literal("failed"), Type.Literal("cancelled")]),
	updatedAt: Type.Optional(Type.Number()), startedAt: Type.Optional(Type.Number()), endedAt: Type.Optional(Type.Number()),
	exitCode: Type.Optional(Type.Union([Type.Number(), Type.Null()])), signal: Type.Optional(Type.String()), error: Type.Optional(Type.String()),
});
export const MonitorParameters = Type.Object({
	action: Type.Optional(stringEnum(["start", "update"])),
	id: Type.Optional(Type.String({ description: "For action=update only; omit on start." })),
	source: Type.Optional(ObservationSourceSchema),
	mode: Type.Optional(stringEnum(["events", "completion"], "Default: completion for job, events otherwise.")),
	description: Type.Optional(Type.String({ minLength: 1, description: "Short label (start)." })),
	watches: Type.Optional(Type.Array(WatchSchema, { maxItems: MAX_WATCHES, description: "events only: literal matches ([] mutes, omitted = all stdout)." })),
	timeout_ms: Type.Optional(Type.Number({ minimum: 1000, maximum: MONITOR_TIMEOUTS.completion.maxMs, description: "Observation timeout (max 1h file/ws, 2h job); ignored if persistent." })),
	persistent: Type.Optional(Type.Boolean({ description: "Disable observation timeout for this session." })),
	notify: Type.Optional(Type.Object({ output: Type.Optional(stringEnum(["turn", "context", "none"])) }, { additionalProperties: false, description: "Live output object; omit for default turn." })),
	loopPrompt: Type.Optional(Type.String({ description: "Optional /loop binding." })),
}, { additionalProperties: false });
export type MonitorInput = Static<typeof MonitorParameters>;
const artifacts = {
	outputPath: Type.String(), stderrPath: Type.String(), outputArchivePath: Type.Optional(Type.String()), stderrArchivePath: Type.Optional(Type.String()),
	logLimitBytes: Type.Optional(Type.Number()), logTruncated: Type.Optional(Type.Boolean()),
	logRemoved: Type.Optional(Type.Boolean()), logError: Type.Optional(Type.String()),
};
export const MonitorReceiptSchema = Type.Object({
	taskId: Type.String(), kind: Type.Union([Type.Literal("file"), Type.Literal("job"), Type.Literal("ws")]),
	mode: Type.Union([Type.Literal("events"), Type.Literal("completion")]), source: ObservationSourceSchema,
	job: Type.Optional(JobSnapshotSchema), timeoutMs: Type.Number(), persistent: Type.Boolean(),
	...artifacts, sourceGap: Type.Optional(Type.Boolean()), sourceError: Type.Optional(Type.String()), updated: Type.Optional(Type.Boolean()),
	notify: Type.Object({ output: Type.String(), terminal: Type.String() }), watches: Type.Optional(Type.Array(WatchStateSchema)),
});
export const MonitorSnapshotSchema = Type.Object({
	id: Type.String(), kind: Type.Union([Type.Literal("file"), Type.Literal("job"), Type.Literal("ws")]),
	mode: Type.Union([Type.Literal("events"), Type.Literal("completion")]), description: Type.String(), source: ObservationSourceSchema,
	job: Type.Optional(JobSnapshotSchema), timeoutMs: Type.Number(), persistent: Type.Boolean(), createdAt: Type.Number(),
	eventCount: Type.Number(), suppressedCount: Type.Number(), globalSuppressedCount: Type.Number(),
	notify: Type.Object({ output: Type.String(), terminal: Type.String() }), resourceActive: Type.Optional(Type.Boolean()), status: Type.String(),
	endedAt: Type.Optional(Type.Number()), loopPrompt: Type.Optional(Type.String()), observationPid: Type.Optional(Type.Number()),
	...artifacts, sourceGap: Type.Optional(Type.Boolean()), sourceError: Type.Optional(Type.String()), watches: Type.Optional(Type.Array(WatchStateSchema)),
});
