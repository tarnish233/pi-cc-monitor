import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { findPiInstall, loadModule } from "./helpers.mjs";
import { createJob } from "./observation-fixtures.mjs";

const { default: factory } = await loadModule("index.ts");
const installed = findPiInstall();
const { Agent } = await import(pathToFileURL(path.join(installed.root, "@earendil-works", "pi-agent-core", "dist", "agent.js")).href);
const { AgentSession, SessionManager } = await import(pathToFileURL(installed.piCodingAgent).href);
const { ExtensionRunner } = await import(pathToFileURL(path.join(installed.root, "@earendil-works", "pi-coding-agent", "dist", "core", "extensions", "runner.js")).href);

/** Use the real Pi message/queue/storage methods, without a provider or credentials. */
function harness(t) {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "delivery-"));
	const session = Object.create(AgentSession.prototype);
	const starts = [];
	Object.assign(session, {
		agent: new Agent({ streamFn: async () => { throw new Error("No model/network calls are allowed in this test"); } }),
		sessionManager: SessionManager.inMemory(cwd),
		_cwd: cwd,
		_entryIdsByMessage: new WeakMap(),
		_boundaryDispatchedMessages: new WeakSet(),
		_turnIndex: 0,
		_isAgentRunActive: true,
		_isEmittingAgentSettled: false,
		_eventListeners: new Set(),
		_steeringMessages: [],
		_followUpMessages: [],
		_pendingNextTurnMessages: [],
		_pendingCustomMessages: [],
		_deferredSettledActions: [],
		_startRun: async ({ message }) => {
			starts.push(message);
			session._appendCustomMessage(message);
		},
	});
	const tools = new Map(), handlers = new Map(), bus = new Map();
	const sent = [], pending = [];
	let stale = false;
	const add = (map, key, fn) => {
		if (!map.has(key)) map.set(key, []);
		map.get(key).push(fn);
		return () => map.set(key, map.get(key).filter(value => value !== fn));
	};
	const pi = {
		registerTool: tool => tools.set(tool.name, tool),
		registerCommand: () => {},
		registerMessageRenderer: () => {},
		registerToolRenderer: () => {},
		getSettings: () => ({ shellPath: process.platform === "win32" ? undefined : "/bin/bash" }),
		getAllTools: () => [...tools.keys()].map(name => ({ name })),
		on: (key, fn) => add(handlers, key, fn),
		events: {
			on: (key, fn) => add(bus, key, fn),
			emit: (key, value) => { for (const fn of bus.get(key) ?? []) fn(value); },
		},
		sendMessage: (message, options) => {
			assert.equal(stale, false, "no stale API call after shutdown");
			sent.push({ message, options });
			pending.push(session.sendCustomMessage(message, options));
		},
	};
	const abortController = new AbortController();
	const ctx = {
		cwd, hasUI: false, mode: "print", ui: {}, signal: abortController.signal,
		sessionManager: session.sessionManager,
		isIdle: () => session.isIdle,
		// Pi's public helper counts user queues, not custom messages.
		hasPendingMessages: () => session.pendingMessageCount > 0,
	};
	pi.events.on("loop:bind-observation", request => { request.acceptedVersion = 1; request.observationGroup = "completion-fixture-loop"; });
	factory(pi);
	const errors = [];
	// Exercise Pi's actual boundary composition, validation and persistence,
	// not a mock that ignores a handler's continuation result.
	session._extensionRunner = Object.assign(Object.create(ExtensionRunner.prototype), {
		extensions: [{ path: "pi-cc-monitor/index.ts", handlers }],
		createContext: () => ctx,
		emitError: error => errors.push(error),
	});
	const emit = async (key, value) => {
		if (key === "agent_settled") session._isEmittingAgentSettled = true;
		try {
			for (const fn of handlers.get(key) ?? []) await fn(value, ctx);
		} finally {
			if (key === "agent_settled") session._isEmittingAgentSettled = false;
		}
		// Real Pi defers triggerTurn sends until all settlement handlers finish.
		for (const action of session._deferredSettledActions.splice(0)) await action();
		await Promise.all(pending.splice(0));
	};
	t.after(async () => {
		await emit("session_shutdown", { reason: "quit" });
		stale = true;
	});
	const finishTurn = async ({ outcome = "completed", tools: withTools = true, afterBoundary } = {}) => {
		if (!session.sessionManager.getBranch().length) {
			session.sessionManager.appendMessage({ role: "user", content: "Continue independent work", timestamp: Date.now() });
		}
		const callId = `independent-${session._turnIndex}`;
		const toolResults = withTools && outcome === "completed" ? [{
			role: "toolResult", toolCallId: callId, toolName: "read", isError: false,
			content: [{ type: "text", text: "independent tool finished" }], timestamp: Date.now(),
		}] : [];
		const message = {
			role: "assistant", api: "test", provider: "test", model: "test", timestamp: Date.now(),
			content: toolResults.length
				? [{ type: "toolCall", id: callId, name: "read", arguments: { path: "notes.md" } }]
				: [{ type: "text", text: "Current response finished" }],
			stopReason: outcome === "completed" ? (toolResults.length ? "toolUse" : "stop") : outcome,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		};
		session.sessionManager.appendMessage(message);
		for (const result of toolResults) session.sessionManager.appendMessage(result);
		session._refreshFinalizedContext();
		// These are the same two stages used by AgentSession.finishTurn and the
		// subsequent low-level turn_end event, with no model or credentials.
		session._boundaryDispatchedMessages.add(message);
		const continuation = await session._dispatchTurnEndBoundary(message, toolResults);
		await Promise.all(pending.splice(0));
		await afterBoundary?.(continuation);
		// The low-level turn_end event uses this prototype method to commit
		// context-only messages after all assistant/tool entries are persisted.
		session._flushPendingCustomMessages();
		session._turnIndex++;
		return continuation;
	};
	return { session, tools, pi, ctx, starts, sent, emit, finishTurn, abortController, errors,
		entries: () => session.sessionManager.getBranch().filter(entry => entry.type === "custom_message") };
}

async function finished(h, extra = {}) {
	const job = createJob(h.ctx.cwd, { state: "succeeded", stdout: "done\n" });
	const receipt = await h.tools.get("Monitor").execute("observe", {
		source: job.source, mode: "completion", description: "delivery regression", ...extra,
	}, undefined, undefined, h.ctx);
	const deadline = Date.now() + 5000;
	while (Date.now() < deadline) {
		const list = await h.tools.get("monitor_list").execute("list", {}, undefined, undefined, h.ctx);
		if (list.details.monitors.find(item => item.id === receipt.details.taskId)?.status === "completed") return receipt;
		await new Promise(resolve => setTimeout(resolve, 10));
	}
	throw new Error("The external result was not observed");
}

test("events terminal outbox survives real Pi clearQueue and aborted settlement", async t => {
	const h = harness(t);
	await finished(h, { mode: "events" });
	assert.equal(h.sent.length, 0);
	assert.deepEqual(h.session.clearQueue(), { steering: [], followUp: [] });
	h.session._isAgentRunActive = false;
	await h.emit("agent_settled", { aborted: true });
	assert.equal(h.sent.length, 1);
	assert.equal(h.starts.length, 0);
	assert.equal(h.entries().length, 1);
	assert.equal(h.sent[0].message.details.mode, "events");
	assert.ok(h.sent[0].message.details.finalLines.includes("done"));
	assert.equal(h.sent[0].options.triggerTurn, false);
	await h.emit("agent_settled", { aborted: false });
	assert.equal(h.sent.length, 1);
});

test("a launch cannot silence the terminal wakeup", async t => {
	const h = harness(t);
	await assert.rejects(() => finished(h, { notify: { terminal: "context" } }), /end, failure and stop always wake/);
});

test("completion stays outside Pi's clearable queues while the agent is busy", async t => {
	const h = harness(t);
	await finished(h);
	assert.equal(h.sent.length, 0);
	assert.equal(h.session.agent.peekQueuedMessages().length, 0);
	assert.equal(h.entries().length, 0);
	h.session._isAgentRunActive = false;
	await h.emit("agent_settled", { aborted: false });
	assert.equal(h.sent.length, 1);
	assert.equal(h.starts.length, 1);
	assert.equal(h.entries().length, 1);
	assert.equal(h.sent[0].options.deliverAs, "followUp");
	assert.equal(h.sent[0].message.details.status, "completed");
	assert.ok(h.sent[0].message.details.stdoutTail.includes("done"));
	await h.emit("agent_settled", { aborted: false });
	assert.equal(h.sent.length, 1, "a second settle never repeats the outcome");
});

for (const clear of [true, false]) {
	test(`${clear ? "Esc clearQueue" : "RPC abort without clearQueue"} preserves completion without restarting`, async t => {
		const h = harness(t);
		await finished(h);
		if (clear) assert.deepEqual(h.session.clearQueue(), { steering: [], followUp: [] });
		h.session._isAgentRunActive = false;
		await h.emit("agent_settled", { aborted: true });
		assert.equal(h.sent.length, 1);
		assert.equal(h.sent[0].options.triggerTurn, false);
		assert.equal(h.starts.length, 0, "the interrupted reply stays interrupted");
		assert.equal(h.entries().length, 1, "the terminal message is really in Pi's session tree");
		assert.equal(h.session.agent.peekQueuedMessages().length, 0);
		await h.emit("agent_settled", { aborted: false });
		assert.equal(h.sent.length, 1, "nothing is delivered a second time");
	});
}

test("busy completion reaches context at the next tool boundary without waiting for settlement", async t => {
	const h = harness(t);
	await finished(h);
	assert.equal(h.sent.length, 0, "completion does not interrupt the active response");
	assert.equal(await h.finishTurn(), true, "one continuation is requested at the boundary");
	assert.equal(h.errors.length, 0, "Pi accepts the boundary and its continuation");
	assert.equal(h.session.isIdle, false, "independent work has not settled");
	assert.equal(h.starts.length, 0, "no separate run is started in the middle of work");
	assert.equal(h.sent.length, 1);
	assert.equal(h.sent[0].options.triggerTurn, false, "context append, not a clearable steering send");
	assert.equal(h.entries().length, 1);
	const messages = h.session.agent.state.messages;
	assert.equal(messages.at(-2).role, "toolResult", "the entire tool batch precedes the completion");
	assert.equal(messages.at(-1).role, "custom", "the next provider request sees the result");
	assert.equal(messages.at(-1).details.status, "completed");
	assert.equal(await h.finishTurn(), false, "the next boundary does not request another continuation");
	h.session._isAgentRunActive = false;
	await h.emit("agent_settled", { aborted: false });
	assert.equal(h.sent.length, 1, "no stale completion after the final report");
	assert.equal(h.starts.length, 0);
});

test("clearQueue before and during boundary handoff cannot discard the completion", async t => {
	const h = harness(t);
	await finished(h);
	h.session.clearQueue();
	await h.finishTurn({ afterBoundary: continuation => {
		assert.equal(continuation, true);
		assert.equal(h.session.agent.peekQueuedMessages().length, 0);
		assert.equal(h.session._pendingCustomMessages.length, 1, "Pi holds a non-clearable context append");
		h.session.clearQueue();
		assert.equal(h.session._pendingCustomMessages.length, 1);
	} });
	assert.equal(h.entries().length, 1);
	assert.equal(h.session._pendingCustomMessages.length, 0);
	h.session.clearQueue();
	assert.equal(h.entries().length, 1, "the persisted outcome survives later Esc too");
});

test("a completion after a text-only response requests one next response, not an idle follow-up", async t => {
	const h = harness(t);
	await finished(h);
	assert.equal(await h.finishTurn({ tools: false }), true);
	assert.equal(h.entries().length, 1);
	assert.equal(h.starts.length, 0);
	assert.equal(h.errors.length, 0);
});

test("multiple terminal outcomes at one boundary coalesce into one continuation", async t => {
	const h = harness(t);
	await finished(h);
	await finished(h);
	assert.equal(await h.finishTurn(), true);
	assert.equal(h.entries().length, 2);
	assert.deepEqual(h.entries().map(entry => entry.details.notifyLevel), ["turn", "turn"]);
	assert.equal(h.starts.length, 0);
	assert.equal(await h.finishTurn(), false);
	assert.equal(h.sent.length, 2);
});

for (const outcome of ["aborted", "error"]) {
	test(`${outcome} response does not force boundary continuation and retains the outbox`, async t => {
		const h = harness(t);
		await finished(h);
		assert.equal(await h.finishTurn({ outcome, tools: false }), false);
		assert.equal(h.sent.length, 0);
		assert.equal(h.entries().length, 0);
		h.session._isAgentRunActive = false;
		await h.emit("agent_settled", { aborted: outcome === "aborted" });
		assert.equal(h.entries().length, 1);
		assert.equal(h.starts.length, outcome === "aborted" ? 0 : 1, "the original settled fallback policy is preserved");
	});
}

test("an already-aborted signal wins over a completed boundary outcome", async t => {
	const h = harness(t);
	await finished(h);
	h.abortController.abort();
	assert.equal(await h.finishTurn(), false);
	assert.equal(h.sent.length, 0);
	h.session._isAgentRunActive = false;
	await h.emit("agent_settled", { aborted: true });
	assert.equal(h.entries().length, 1);
	assert.equal(h.starts.length, 0);
});

test("a failed boundary publish stays protected and never requests an empty continuation", async t => {
	const h = harness(t);
	await finished(h);
	const send = h.pi.sendMessage;
	h.pi.sendMessage = () => { throw new Error("publish temporarily unavailable"); };
	assert.equal(await h.finishTurn(), false);
	assert.equal(h.entries().length, 0);
	assert.equal(h.errors.length, 0);
	h.pi.sendMessage = send;
	assert.equal(await h.finishTurn(), true);
	assert.equal(h.entries().length, 1);
});

test("an idle completion retries repeated synchronous rejections with no lifecycle event", async t => {
	const h = harness(t);
	h.session._isAgentRunActive = false;
	const send = h.pi.sendMessage;
	const attempts = [];
	h.pi.sendMessage = (message, options) => {
		attempts.push(options.triggerTurn);
		if (attempts.length <= 2) throw new Error("fixture: host temporarily unavailable");
		send(message, options);
	};
	await finished(h);
	assert.equal(await delivered(h), 1);
	assert.deepEqual(attempts, [true, false, false]);
	assert.equal(h.starts.length, 0, "retry appends context without starting a turn");
	assert.equal(h.entries().length, 1);
});

for (const boundary of ["idle", "new run", "abort", "cancelled tree", "cancelled compaction"]) test(`Monitor’s rejected batch wake respects the ${boundary} boundary`, async t => {
	const h = harness(t);
	const first = (await finished(h)).details.taskId;
	const last = (await finished(h)).details.taskId;
	const send = h.pi.sendMessage, attempts = [];
	h.pi.sendMessage = (message, options) => {
		attempts.push([message.details.monitorId, options.triggerTurn]);
		if (attempts.length === 2) throw new Error("transient failure of the batch wake");
		send(message, options);
	};
	h.session._isAgentRunActive = false;
	await h.emit("agent_settled", { aborted: false });
	assert.deepEqual(attempts, [[first, false], [last, true]]);
	assert.equal(h.entries().length, 1);
	assert.equal(h.starts.length, 0);
	if (boundary === "abort" || boundary === "new run") {
		await h.emit("agent_start", {});
		if (boundary === "abort") await h.emit("agent_settled", { aborted: true });
	} else if (boundary === "cancelled tree") {
		await h.emit("session_before_tree", {});
	} else if (boundary === "cancelled compaction") {
		await h.emit("session_before_compact", { reason: "manual" });
	}
	const end = Date.now() + 3000;
	while (h.entries().length < 2 && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 10));
	assert.deepEqual(h.entries().map(entry => entry.details.monitorId), [first, last], "both facts are in Pi’s tree once, in order");
	assert.deepEqual(attempts, [[first, false], [last, true], [last, boundary === "idle"]]);
	assert.equal(h.starts.length, boundary === "idle" ? 1 : 0);
	assert.equal(h.session.agent.peekQueuedMessages().length, 0);
});

test("events terminal results use the same safe boundary, leaving live output routing unchanged", async t => {
	const h = harness(t);
	await finished(h, { mode: "events" });
	assert.equal(h.sent.length, 0);
	assert.equal(await h.finishTurn(), true);
	assert.equal(h.entries().length, 1);
	assert.equal(h.entries()[0].details.mode, "events");
	assert.ok(h.entries()[0].details.finalLines.includes("done"));
});

test("a stopped loop cannot be revived by the next boundary", async t => {
	const h = harness(t);
	await finished(h, { loopPrompt: "check the deploy" });
	h.pi.events.emit("loop:stopped", { observationGroups: ["completion-fixture-loop"], reason: "stopped" });
	assert.equal(await h.finishTurn(), false);
	assert.equal(h.sent.length, 0);
	assert.equal(h.entries().length, 0);
});

test("an already-idle completion starts one follow-up immediately", async t => {
	const h = harness(t);
	h.session._isAgentRunActive = false;
	await finished(h);
	assert.equal(h.sent.length, 1);
	assert.equal(h.starts.length, 1);
	assert.equal(h.entries().length, 1);
});

test("successful manual compaction waits until idle and wakes once for the whole batch", async t => {
	const h = harness(t);
	h.session._isAgentRunActive = false;
	h.session._compactionAbortController = new AbortController();
	await h.emit("session_before_compact", { reason: "manual" });
	const first = (await finished(h)).details.taskId;
	await h.emit("session_compact", { reason: "manual", willRetry: false });
	// A later extension hook can still be running after Monitor sees session_compact.
	const job = createJob(h.ctx.cwd, { stdout: "DURING COMPACTION\n" });
	const live = await h.tools.get("Monitor").execute("compact-live", {
		source: job.source, mode: "events", description: "still running after compaction",
	}, undefined, undefined, h.ctx);
	await waitForBufferedBatch(live.details.outputPath, "DURING COMPACTION");
	const last = (await finished(h)).details.taskId;
	assert.equal(h.sent.length, 0, "the session is still compacting");

	h.session._compactionAbortController = undefined;
	assert.equal(await delivered(h), 3, "manual compaction does not emit agent_settled");
	assert.deepEqual(h.entries().map(entry => entry.details.monitorId), [live.details.taskId, first, last]);
	assert.deepEqual(h.sent.map(send => send.options.triggerTurn), [false, false, true]);
	assert.equal(h.starts.length, 1);
	await h.emit("agent_settled", { aborted: false });
	assert.equal(h.sent.length, 3, "a later settlement does not redeliver the batch");
});

for (const [output, aborted] of [["turn", false], ["context", false], ["turn", true]]) test(`manual compaction respects live-only notify.output=${output}, late Esc=${aborted}`, async t => {
	const h = harness(t);
	h.session._isAgentRunActive = false;
	const compaction = new AbortController();
	h.session._compactionAbortController = compaction;
	await h.emit("session_before_compact", { reason: "manual", signal: compaction.signal });
	const job = createJob(h.ctx.cwd, { stdout: "DURING COMPACTION\n" });
	const live = await h.tools.get("Monitor").execute("compact-live", {
		source: job.source, mode: "events", description: "live during compaction", notify: { output },
	}, undefined, undefined, h.ctx);
	await waitForBufferedBatch(live.details.outputPath, "DURING COMPACTION");
	await h.emit("session_compact", { reason: "manual", willRetry: false });
	if (aborted) compaction.abort();
	h.session._compactionAbortController = undefined;
	assert.equal(await delivered(h), 1);
	assert.deepEqual(h.entries().map(entry => entry.details.cause), ["output"]);
	const wakes = output === "turn" && !aborted;
	assert.equal(h.sent[0].options.triggerTurn, wakes);
	assert.equal(h.starts.length, wakes ? 1 : 0);
});

test("automatic compaction leaves delivery to the active run's next boundary", async t => {
	const h = harness(t);
	h.session._autoCompactionAbortController = new AbortController();
	await finished(h);
	await h.emit("session_compact", { reason: "threshold", willRetry: true });
	assert.equal(h.sent.length, 0);
	h.session._autoCompactionAbortController = undefined;
	assert.equal(await h.finishTurn({ tools: false }), true);
	assert.equal(h.entries().length, 1);
	assert.equal(h.starts.length, 0, "continuation runs inside the original run");
});

test("cancelled manual compaction preserves the pending result without a new turn", async t => {
	const h = harness(t);
	h.session._isAgentRunActive = false;
	h.session._compactionAbortController = new AbortController();
	await finished(h);
	h.session._compactionAbortController = undefined;
	await h.emit("session_compact_failed", { reason: "manual", aborted: true });
	assert.equal(h.entries().length, 1);
	assert.equal(h.sent[0].options.triggerTurn, false);
	assert.equal(h.starts.length, 0);
});

test("a stopped loop discards its unsent completion instead of resurrecting the loop", async t => {
	const h = harness(t);
	await finished(h, { loopPrompt: "check the deploy" });
	h.pi.events.emit("loop:stopped", { observationGroups: ["completion-fixture-loop"], reason: "stopped" });
	h.session._isAgentRunActive = false;
	await h.emit("agent_settled", { aborted: false });
	assert.equal(h.sent.length, 0);
	assert.equal(h.starts.length, 0);
});

test("the old runtime does not deliver pending wakes after reload shutdown", async t => {
	const h = harness(t);
	await finished(h);
	await h.emit("session_shutdown", { reason: "reload" });
	h.session._isAgentRunActive = false;
	await h.emit("agent_settled", { aborted: false });
	assert.equal(h.sent.length, 0);
	assert.equal(h.starts.length, 0);
});

/** The real navigateTree control flow with a scripted session_before_tree outcome. */
function treeHarness(t, beforeTree) {
	const h = harness(t);
	h.session._isAgentRunActive = false;
	h.session._extensionRunner = {
		hasHandlers: type => type === "session_before_tree",
		emit: async event => {
			if (event.type === "session_before_tree") return beforeTree(event, h);
			await h.emit(event.type, event);
		},
	};
	// Tool loadout restoration is unrelated to delivery and needs the full runtime.
	h.session._restoreToolsFromTranscript = () => {};
	return h;
}

async function delivered(h, timeoutMs = 3000) {
	const until = Date.now() + timeoutMs;
	while (!h.sent.length && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 10));
	return h.sent.length;
}

test("a cancelled tree navigation delivers the stranded completion context-only, once", async t => {
	let release;
	const gate = new Promise(resolve => release = resolve);
	const h = treeHarness(t, async () => { await gate; return { cancel: true }; });
	try {
		const target = h.session.sessionManager.appendCustomEntry("target", {});
		h.session.sessionManager.appendCustomEntry("leaf", {});
		const nav = h.session.navigateTree(target);
		assert.equal(h.session.isIdle, false, "navigation counts as busy");
		await finished(h);
		assert.equal(h.sent.length, 0, "the outcome waits while navigation is in flight");
		release();
		assert.deepEqual(await nav, { cancelled: true });
		assert.equal(h.session.isIdle, true, "cancel returns to idle without session_tree or agent_settled");
		assert.equal(await delivered(h), 1, "the idle fallback delivers without any unrelated input");
		assert.equal(h.sent[0].options.triggerTurn, false, "context-only: an interrupted turn is not restarted");
		assert.equal(h.starts.length, 0);
		assert.equal(h.entries().length, 1, "the outcome is really in the session tree");
		await h.emit("agent_settled", { aborted: false });
		assert.equal(h.sent.length, 1, "a later settlement never repeats the outcome");
	} finally {
		release();
	}
});

test("a throwing tree navigation also recovers through the idle fallback", async t => {
	let release;
	const gate = new Promise(resolve => release = resolve);
	const h = treeHarness(t, async () => { await gate; throw new Error("tree exploded"); });
	try {
		const target = h.session.sessionManager.appendCustomEntry("target", {});
		h.session.sessionManager.appendCustomEntry("leaf", {});
		const nav = h.session.navigateTree(target);
		await finished(h);
		assert.equal(h.sent.length, 0);
		release();
		await assert.rejects(nav, /tree exploded/);
		assert.equal(h.session.isIdle, true);
		assert.equal(await delivered(h), 1);
		assert.equal(h.sent[0].options.triggerTurn, false);
		assert.equal(h.starts.length, 0);
	} finally {
		release();
	}
});

test("an aborted branch summary delivers the stranded completion context-only", async t => {
	let release;
	const gate = new Promise(resolve => release = resolve);
	const h = treeHarness(t, async () => { await gate; h.session._branchSummaryAbortController.abort(); });
	try {
		// Real summarization plumbing, fake provider: the abort is terminal, never retried.
		Object.defineProperty(h.session, "model", { value: { contextWindow: 128000 } });
		h.session.settingsManager = { getBranchSummarySettings: () => ({}), getRetrySettings: () => ({ enabled: false }) };
		h.session._getSummarizationRequestAuth = async () => ({ model: h.session.model, apiKey: "test", headers: {}, env: {} });
		h.session._summarizationRetryCallbacks = () => ({});
		h.session.agent = { state: { messages: h.session.agent.state.messages }, streamFunction: async () => ({ result: async () => ({ role: "assistant", content: [], stopReason: "aborted", timestamp: Date.now() }) }) };
		const target = h.session.sessionManager.appendCustomEntry("target", {});
		h.session.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: "branch work" }], timestamp: Date.now() });
		const nav = h.session.navigateTree(target, { summarize: true });
		await finished(h);
		assert.equal(h.sent.length, 0);
		release();
		assert.deepEqual(await nav, { cancelled: true, aborted: true });
		assert.equal(h.session.isIdle, true);
		assert.equal(await delivered(h), 1);
		assert.equal(h.sent[0].options.triggerTurn, false);
		assert.equal(h.starts.length, 0);
	} finally {
		release();
	}
});

test("a completed navigation still flushes through session_tree with its normal wakeup", async t => {
	let release;
	const gate = new Promise(resolve => release = resolve);
	const h = treeHarness(t, async () => { await gate; });
	try {
		const target = h.session.sessionManager.appendCustomEntry("target", {});
		h.session.sessionManager.appendCustomEntry("leaf", {});
		const nav = h.session.navigateTree(target);
		await finished(h);
		assert.equal(h.sent.length, 0);
		release();
		await nav;
		assert.equal(h.sent.length, 1, "session_tree keeps owning the delivery");
		assert.equal(h.sent[0].options.triggerTurn, true, "the normal terminal wakeup is preserved");
		assert.equal(h.starts.length, 1);
		await new Promise(resolve => setTimeout(resolve, 300));
		assert.equal(h.sent.length, 1, "the idle fallback never duplicates a session_tree delivery");
	} finally {
		release();
	}
});

test("shutdown cancels the idle fallback before its first await", async t => {
	const h = harness(t);
	await finished(h);
	assert.equal(h.sent.length, 0);
	await h.emit("session_shutdown", { reason: "quit" });
	h.session._isAgentRunActive = false;
	await new Promise(resolve => setTimeout(resolve, 400));
	assert.equal(h.sent.length, 0, "the fallback timer must not fire on the disposed runtime");
	assert.equal(h.starts.length, 0);
});

async function waitForBufferedBatch(outputPath, text) {
	const deadline = Date.now() + 5000;
	while (Date.now() < deadline) {
		if (fs.existsSync(outputPath) && fs.readFileSync(outputPath, "utf8").includes(text)) {
			// Exceed the 200ms LineBatcher window so the matched line has flushed out of batcher into pendingLive.
			await new Promise(resolve => setTimeout(resolve, 260));
			return;
		}
		await new Promise(resolve => setTimeout(resolve, 10));
	}
	throw new Error(`Observation copy ${outputPath} never recorded ${text}`);
}

async function snapshotOf(h, id) {
	const list = await h.tools.get("monitor_list").execute("list", {}, undefined, undefined, h.ctx);
	return list.details.monitors.find(item => item.id === id);
}

async function waitForStatus(h, id, status) {
	const deadline = Date.now() + 5000;
	while (Date.now() < deadline) {
		if ((await snapshotOf(h, id))?.status === status) return;
		await new Promise(resolve => setTimeout(resolve, 10));
	}
	throw new Error(`Monitor ${id} never reached status ${status}`);
}

test("busy live events stay out of steeringQueue, drop stale progress on job completion, and flush in model-visible order at turn_end", async t => {
	const h = harness(t);
	const liveJob = createJob(h.ctx.cwd, { stdout: "STEP 1\n" });
	const live = await h.tools.get("Monitor").execute("call-a", {
		source: liveJob.source, mode: "events", description: "still running",
	}, undefined, undefined, h.ctx);
	await waitForBufferedBatch(live.details.outputPath, "STEP 1");
	fs.appendFileSync(liveJob.stdout, "STEP 2\n");
	await waitForBufferedBatch(live.details.outputPath, "STEP 2");

	const doneJob = createJob(h.ctx.cwd, { stdout: "STALE PROGRESS\n" });
	const done = await h.tools.get("Monitor").execute("call-b", {
		source: doneJob.source, mode: "events", description: "completes before boundary",
	}, undefined, undefined, h.ctx);
	await waitForBufferedBatch(done.details.outputPath, "STALE PROGRESS");
	doneJob.status("succeeded");
	await waitForStatus(h, done.details.taskId, "completed");

	assert.equal(h.sent.length, 0, "busy events and completions wait for the turn boundary");
	assert.equal(h.entries().length, 0);
	assert.equal(h.session.agent.peekQueuedMessages().length, 0, "nothing enters Pi's one-at-a-time steering queue");
	assert.equal((await snapshotOf(h, live.details.taskId)).eventCount, 0, "buffered events are not counted as delivered yet");
	assert.equal((await snapshotOf(h, done.details.taskId)).eventCount, 0, "dropped stale events are not counted as delivered");

	assert.equal(await h.finishTurn(), true, "one continuation covers the whole flushed batch");
	assert.equal(h.errors.length, 0);
	assert.equal(h.session.agent.peekQueuedMessages().length, 0);
	assert.equal(h.sent.length, 3, "two live batches for the running monitor + one terminal completion; stale progress dropped");
	// Verify real Pi session persistence and model-visible context order, not just sendMessage call order.
	const entries = h.entries();
	assert.deepEqual(
		entries.map(entry => [entry.details.monitorId, entry.details.cause, entry.details.eventCount]),
		[
			[live.details.taskId, "output", 1],
			[live.details.taskId, "output", 2],
			[done.details.taskId, "job", 0],
		],
	);
	assert.match(entries[0].content, /STEP 1/);
	assert.match(entries[1].content, /STEP 2/);
	const customInContext = h.session.agent.state.messages.filter(msg => msg.role === "custom");
	assert.deepEqual(customInContext.map(msg => [msg.details.monitorId, msg.details.cause]), [
		[live.details.taskId, "output"],
		[live.details.taskId, "output"],
		[done.details.taskId, "job"],
	]);
	assert.equal((await snapshotOf(h, live.details.taskId)).eventCount, 2);
	assert.equal((await snapshotOf(h, done.details.taskId)).eventCount, 0);
	assert.equal(await h.finishTurn(), false, "no lingering one-at-a-time follow-up turns");
});

test("busy context-only live output appends at turn_end without requesting a continuation", async t => {
	const h = harness(t);
	const job = createJob(h.ctx.cwd, { stdout: "QUIET STEP\n" });
	const watch = await h.tools.get("Monitor").execute("call-ctx", {
		source: job.source, mode: "events", description: "quiet live", notify: { output: "context" },
	}, undefined, undefined, h.ctx);
	await waitForBufferedBatch(watch.details.outputPath, "QUIET STEP");
	assert.equal(h.sent.length, 0);
	assert.equal((await snapshotOf(h, watch.details.taskId)).eventCount, 0);
	assert.equal(await h.finishTurn(), false, "context-only output must not request a continuation turn");
	assert.equal(h.entries().length, 1);
	assert.equal(h.entries()[0].details.notifyLevel, "context");
	assert.equal((await snapshotOf(h, watch.details.taskId)).eventCount, 1);
});

test("busy monitor_stop folds buffered live batches into finalLines while action=update drops them without counting", async t => {
	const h = harness(t);
	const stopJob = createJob(h.ctx.cwd, { stdout: "PRE-STOP LINE\n" });
	const stopped = await h.tools.get("Monitor").execute("call-stop", {
		source: stopJob.source, mode: "events", description: "stopped busy",
	}, undefined, undefined, h.ctx);
	await waitForBufferedBatch(stopped.details.outputPath, "PRE-STOP LINE");
	const stopReceipt = await h.tools.get("monitor_stop").execute("stop-1", { id: stopped.details.taskId }, undefined, undefined, h.ctx);
	assert.equal(stopReceipt.details.stopped, true);
	assert.ok(stopReceipt.details.finalLines?.includes("PRE-STOP LINE"), "buffered live output must be returned synchronously in finalLines");
	assert.match(stopReceipt.content[0].text, /Final matched output:\n.*PRE-STOP LINE/);
	assert.equal((await snapshotOf(h, stopped.details.taskId)).eventCount, 1);

	const muteJob = createJob(h.ctx.cwd, { stdout: "STALE MUTE\n" });
	const muted = await h.tools.get("Monitor").execute("call-mute", {
		source: muteJob.source, mode: "events", description: "muted busy",
	}, undefined, undefined, h.ctx);
	await waitForBufferedBatch(muted.details.outputPath, "STALE MUTE");
	await h.tools.get("Monitor").execute("upd-1", { action: "update", id: muted.details.taskId, watches: [] }, undefined, undefined, h.ctx);
	assert.equal((await snapshotOf(h, muted.details.taskId)).eventCount, 0, "dropped events must not inflate delivered eventCount");

	assert.equal(await h.finishTurn(), false, "no folded/dropped events trigger an extra turn");
	assert.equal(h.sent.length, 0);
	assert.equal(h.entries().length, 0);
});

test("busy non-job timeout folds buffered live batches into the terminal card", async t => {
	const h = harness(t);
	const job = createJob(h.ctx.cwd, { stdout: "BEFORE TIMEOUT\n" });
	const watch = await h.tools.get("Monitor").execute("call-timeout", {
		source: job.fileSource, mode: "events", description: "timeout busy", timeout_ms: 1000,
	}, undefined, undefined, h.ctx);
	await waitForBufferedBatch(watch.details.outputPath, "BEFORE TIMEOUT");
	await waitForStatus(h, watch.details.taskId, "timed_out");
	assert.equal(h.sent.length, 0);
	assert.equal(await h.finishTurn(), true);
	const entries = h.entries();
	assert.equal(entries.length, 1);
	assert.equal(entries[0].details.cause, "timeout");
	assert.ok(entries[0].details.finalLines.includes("BEFORE TIMEOUT"));
	assert.equal(entries[0].details.eventCount, 1);
});

test("agent_settled flushes buffered live events before completions with a single wakeup, and honors Esc abort", async t => {
	const h = harness(t);
	const liveJob = createJob(h.ctx.cwd, { stdout: "SETTLE LIVE 1\n" });
	const live = await h.tools.get("Monitor").execute("call-s1", {
		source: liveJob.source, mode: "events", description: "settle live",
	}, undefined, undefined, h.ctx);
	await waitForBufferedBatch(live.details.outputPath, "SETTLE LIVE 1");
	await finished(h);
	assert.equal(h.sent.length, 0);
	h.session._isAgentRunActive = false;
	await h.emit("agent_settled", { aborted: false });
	assert.equal(h.entries().length, 2);
	assert.deepEqual(h.entries().map(entry => entry.details.cause), ["output", "job"]);
	assert.equal(h.sent[0].options.triggerTurn, false, "live event appends before the sole terminal wakeup");
	assert.equal(h.sent[1].options.triggerTurn, true);
	assert.equal(h.starts.length, 1, "at most one idle run starts for the combined flush");

	// Esc abort stores buffered live events without restarting a run.
	h.session._isAgentRunActive = true;
	fs.appendFileSync(liveJob.stdout, "SETTLE LIVE 2\n");
	await waitForBufferedBatch(live.details.outputPath, "SETTLE LIVE 2");
	assert.equal(h.entries().length, 2);
	h.session._isAgentRunActive = false;
	await h.emit("agent_settled", { aborted: true });
	assert.equal(h.entries().length, 3);
	assert.equal(h.sent[2].options.triggerTurn, false);
	assert.equal(h.starts.length, 1, "Esc abort never starts a new run");
	assert.equal((await snapshotOf(h, live.details.taskId)).eventCount, 2);
});
