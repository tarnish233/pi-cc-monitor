/** Static observation-only tool metadata. No dynamic prompt hooks or runner adapters. */
import { fileURLToPath } from "node:url";

/**
 * The recorder shipped with this package. Naming its resolved path once makes the
 * correct job metadata the path of least resistance, instead of asking every
 * model to re-derive the v1 contract in a fresh script.
 */
export const JOB_RECORDER = fileURLToPath(new URL("./examples/job-wrapper.py", import.meta.url));
export const MONITOR_TIMEOUTS = {
	events: { defaultMs: 300_000, maxMs: 3_600_000 },
	completion: { defaultMs: 1_800_000, maxMs: 7_200_000 },
} as const;

export const MONITOR_DESCRIPTION = `Observe files, external job status, or a WebSocket without owning the task. Use directly for a supplied source; no Bash preflight. Monitor never starts, cancels, restarts or signals jobs — start jobs via a native external runner (user/project choice, else tmux; do not auto-install).

- sources: \`file\` uses \`stdout\`/\`stderr\` (distinct paths, not \`path\`); \`ws\` uses \`url\`; \`job\` uses \`manifest\` (pi-cc-job v1). To track a background job's completion, launch it via the bundled recorder and attach a \`job\` source: \`python3 ${JOB_RECORDER} --runner <name> --runner-id <id> <new-run-dir> -- <cmd...>\` (creates \`<new-run-dir>\` exclusively; copy to remote storage first for remote \`host\`). Keep job files/outputs in stable project storage, not Monitor's copies.
- modes: \`events\` streams matched output (for \`job\`, also reports terminal status — never open a second \`completion\` monitor; use \`action=update\` to mute/revise \`watches\`). \`completion\` waits quietly for a \`job\` terminal status. Observation EOF, timeout, stop, or SSH error is never a job verdict; reconnect rather than resubmitting.
- waiting: start returns an observation receipt only. Continue independent work or end your turn briefly; never poll, sleep, or re-read logs to wait.
- update: \`action=update\` accepts only \`id\`, \`watches\`, \`notify\` (no source or lifetime changes).`;

export const MONITOR_PROMPT_GUIDELINES: readonly string[] = [];
export const MONITOR_SNIPPET = "Observe files, external job status or WebSocket events without owning the business task";
export const MONITOR_STOP_SNIPPET = "Stop observation only; never cancel or signal the external job";
export const MONITOR_LIST_SNIPPET = "List observations with external job reports kept separate from watcher state";
