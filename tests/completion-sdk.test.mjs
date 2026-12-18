/** Complete Pi SDK agent-loop checks with scripted responses, no network or real credentials. */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { extensionDir, findPiInstall } from "./helpers.mjs";
import { createJob } from "./observation-fixtures.mjs";

const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } =
	await import(pathToFileURL(findPiInstall().piCodingAgent).href);

async function until(predicate) {
	const deadline = Date.now() + 5000;
	while (Date.now() < deadline) {
		if (await predicate()) return;
		await new Promise(resolve => setTimeout(resolve, 10));
	}
	throw new Error("SDK fixture did not reach the expected state");
}

const terminalEntries = session => session.sessionManager.getBranch().filter(entry =>
	entry.type === "custom_message" && entry.customType === "Monitor" && entry.details?.cause === "job");
const compactedSummary = "Continue when the observed jobs finish.";
// The provider receives custom entries as user-role text, not their metadata.
const messageText = message => typeof message.content === "string" ? message.content : message.content.map(block => block.text ?? "").join("");
const isCompletion = message => message.role === "user" && messageText(message).includes("SDK-COMPLETED");
const hasCompletion = messages => messages.some(isCompletion);

const cases = [
	{ boundary: "tool batch" },
	{ boundary: "streamed text" },
	{ boundary: "tool batch", jobs: 2 },
	{ boundary: "streamed text", queued: true },
	{ boundary: "streamed text", aborted: true },
	{ boundary: "manual compaction", jobs: 2 },
	{ boundary: "manual compaction", jobs: 2, queued: true },
];
for (const { boundary, jobs = 1, queued = false, aborted = false } of cases) {
	test(`real SDK safe ${boundary}: jobs=${jobs}, queued=${queued}, aborted=${aborted}`, async t => {
		const manualCompaction = boundary === "manual compaction";
		const promptAfterCompaction = manualCompaction && queued;
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "monitor-sdk-"));
		const cwd = path.join(root, "project"), agentDir = path.join(root, "agent");
		fs.mkdirSync(cwd);
		fs.mkdirSync(agentDir);
		const fixtures = Array.from({ length: jobs }, () => createJob(cwd));
		const provider = `monitor-fixture-${boundary.replaceAll(" ", "-")}`;
		const model = {
			id: "scripted", name: "scripted", api: "openai-completions", provider,
			baseUrl: "http://127.0.0.1:1", reasoning: false, input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000, maxTokens: 1024,
		};
		const settingsManager = SettingsManager.inMemory({
			cacheWarming: "off", compaction: { enabled: false, keepRecentTokens: 1 }, retry: { enabled: false },
		});
		const modelRuntime = await ModelRuntime.create({
			authPath: path.join(agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false,
		});
		modelRuntime.registerProvider(provider, {
			api: model.api, baseUrl: model.baseUrl, apiKey: "fixture-not-a-real-credential", models: [model],
			streamSimple: () => { throw new Error("Provider/network calls are forbidden in this fixture"); },
		});
		let session, abortPromise, queuedPrompt, terminalCountWhileBusy;
		const errors = [], events = [], requests = [];
		const expectedRequests = aborted ? 2 : promptAfterCompaction ? 4 : 3;
		t.after(async () => {
			try {
				if (session) await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			} finally {
				session?.dispose();
				modelRuntime.unregisterProvider(provider);
				fs.rmSync(root, { recursive: true, force: true });
			}
		});
		const completeDuringCurrentWork = async () => {
			for (const fixture of fixtures) { fs.appendFileSync(fixture.stdout, "SDK-COMPLETED\n"); fixture.status("succeeded"); }
			await until(async () => {
				const runner = session.extensionRunner;
				const list = await runner.getToolDefinition("monitor_list").execute("inspect", {}, undefined, undefined, runner.createContext());
				return list.details.monitors.length === jobs && list.details.monitors.every(item => item.status === "completed");
			});
			terminalCountWhileBusy = terminalEntries(session).length;
		};
		const loader = new DefaultResourceLoader({
			cwd, agentDir, settingsManager,
			additionalExtensionPaths: [path.join(extensionDir, "index.ts")],
			noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
			extensionFactories: [pi => {
				if (manualCompaction) pi.on("session_before_compact", async ({ reason, preparation }, ctx) => {
					assert.equal(reason, "manual");
					assert.equal(ctx.isIdle(), false);
					await completeDuringCurrentWork();
					const { firstKeptEntryId, tokensBefore } = preparation;
					return { compaction: { summary: compactedSummary, firstKeptEntryId, tokensBefore } };
				});
				pi.registerTool({
					name: "independent_work", label: "Independent work", description: "Fixture independent analysis",
					parameters: { type: "object", properties: {}, additionalProperties: false },
					async execute() {
						await completeDuringCurrentWork();
						return { content: [{ type: "text", text: "Independent analysis finished" }], details: {} };
					},
				});
			}],
		});
		await loader.reload();
		assert.deepEqual(loader.getExtensions().errors, []);
		({ session } = await createAgentSession({
			cwd, agentDir, model, modelRuntime, thinkingLevel: "off", settingsManager,
			resourceLoader: loader, sessionManager: SessionManager.inMemory(cwd), noTools: true,
		}));
		await session.bindExtensions({ mode: "print", onError: error => errors.push(error) });
		session.subscribe(event => {
			events.push(event.type);
			// The interactive host submits input queued during /compact at compaction_end.
			if (promptAfterCompaction && event.type === "compaction_end") {
				queuedPrompt = session.prompt("Separate queued request");
			}
		});
		// Keep real AgentSession request preparation, tool execution, persistence,
		// boundaries and settlement; only replace the provider's response stream.
		session.agent.streamFunction = async (_model, context) => {
			const index = requests.length;
			requests.push(structuredClone(context.messages));
			let content;
			if (index === 0) {
				content = Array.from({ length: jobs }, (_, job) => ({
					type: "toolCall", id: `launch-${job}`, name: "Monitor", arguments: {
						source: fixtures[job].source, mode: "completion", description: `SDK completion ${job}`, timeout_ms: 10000,
					},
				}));
			} else if (index === 1 || (promptAfterCompaction && index === 2)) {
				content = boundary === "tool batch"
					? [{ type: "toolCall", id: "independent", name: "independent_work", arguments: {} }]
					: [{ type: "text", text: "Independent phase finished; ready to incorporate the background result" }];
			} else {
				content = [{ type: "text", text: "Final response using SDK-COMPLETED" }];
			}
			const message = {
				role: "assistant", api: model.api, provider, model: model.id, content,
				stopReason: content[0].type === "toolCall" ? "toolUse" : "stop", timestamp: Date.now(),
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			};
			return {
				async *[Symbol.asyncIterator]() {
					yield { type: "start", partial: { ...message, content: [], stopReason: "pending" } };
					if (index === 1 && boundary === "streamed text") {
						await completeDuringCurrentWork();
						if (queued) await session.followUp("Separate queued request");
						if (aborted) {
							abortPromise = session.abort();
							throw Object.assign(new Error("fixture aborted"), { name: "AbortError" });
						}
					}
					yield { type: "done", reason: message.stopReason, message };
				},
				result: async () => message,
			};
		};
		await session.prompt("Start background work and continue independent analysis before using its result");
		await abortPromise;
		if (manualCompaction) {
			assert.equal(requests.length, 2, "the original run went idle before compaction");
			await session.compact();
			await queuedPrompt;
			await until(() => requests.length >= expectedRequests && session.isIdle);
		}
		// Pi turns a thrown provider callback into an error response. Assert on
		// captured requests and the persisted reply outside that callback.
		assert.equal(requests.length, expectedRequests, "no duplicate request or aborted wakeup");
		assert.equal(terminalCountWhileBusy, 0, "completion is not inserted mid-response or mid-batch");
		assert.equal(hasCompletion(requests[1]), false);
		if (promptAfterCompaction) assert.equal(hasCompletion(requests[2]), false, "the queued request reaches a safe delivery boundary");
		const entries = terminalEntries(session);
		assert.equal(entries.length, jobs);
		assert.ok(entries.every(entry => entry.details.stdoutTail.includes("SDK-COMPLETED")));
		if (!aborted) {
			const context = requests.at(-1);
			for (const entry of entries) assert.ok(context.some(message => isCompletion(message) && messageText(message).includes(entry.content)),
				"the next provider request includes each completion");
			if (manualCompaction) assert.ok(context.some(message => message.role === "user" && messageText(message).includes(compactedSummary)), "the request uses the compacted context");
			if (queued) assert.ok(context.some(message => message.role === "user" && messageText(message) === "Separate queued request"));
			if (boundary === "tool batch") {
				const notice = context.findIndex(isCompletion);
				const result = context.findIndex(message => message.role === "toolResult" && message.toolCallId === "independent");
				assert.ok(result >= 0 && notice > result, "the completion follows the complete tool batch");
			}
			const final = session.sessionManager.getBranch().findLast(entry => entry.type === "message" && entry.message.role === "assistant")?.message;
			assert.equal(final?.stopReason, "stop");
			assert.deepEqual(final.content, [{ type: "text", text: "Final response using SDK-COMPLETED" }]);
		}
		const runs = manualCompaction ? 2 : 1;
		assert.equal(events.filter(type => type === "agent_start").length, runs);
		assert.equal(events.filter(type => type === "agent_settled").length, runs, "no stale result launches another run");
		assert.equal(session.isIdle, true);
		assert.deepEqual(errors, []);
	});
}
