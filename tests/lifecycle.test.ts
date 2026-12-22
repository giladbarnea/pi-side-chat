import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, InMemoryCredentialStore, type AssistantMessage } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionFactory,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { AgentViewer } from "../agent-viewer.ts";
import { reportAgentFailure, runChildTurns, subscribeToChildSession } from "../runner.ts";
import type { AgentResultMessage, ExtensionAPI, RunningAgent, Theme, UIContext } from "../shared.ts";
import { UserAgentWidget } from "../widget.ts";

async function createHarness(
	extension: ExtensionFactory = () => undefined,
	responseError: (requestNumber: number) => string | undefined = () => undefined,
	apiKey = "test-only",
) {
	const directory = mkdtempSync(join(tmpdir(), "pi-user-agents-lifecycle-"));
	const settingsManager = SettingsManager.inMemory({
		compaction: { enabled: false },
		retry: { enabled: false, maxRetries: 1, baseDelayMs: 1 },
	});
	const modelRuntime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(),
		modelsPath: null,
		modelsStorePath: join(directory, "models-cache.json"),
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	modelRuntime.registerProvider("lifecycle-test", {
		api: "openai-completions",
		apiKey,
		baseUrl: "http://unused.invalid",
		models: [{
			id: "test",
			name: "test",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 100_000,
			maxTokens: 1000,
		}],
	});
	const model = modelRuntime.getModel("lifecycle-test", "test");
	if (!model) throw new Error("Test provider did not register its model");
	const resourceLoader = new DefaultResourceLoader({
		cwd: directory,
		agentDir: directory,
		settingsManager,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		extensionFactories: [extension],
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd: directory,
		agentDir: directory,
		resourceLoader,
		settingsManager,
		modelRuntime,
		model,
		sessionManager: SessionManager.inMemory(directory),
		noTools: "all",
	});
	let responseCount = 0;
	session.agent.streamFunction = () => {
		responseCount += 1;
		const errorMessage = responseError(responseCount);
		const message: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: `Answer ${responseCount}` }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: errorMessage ? "error" : "stop",
			errorMessage,
			timestamp: Date.now(),
		};
		const stream = createAssistantMessageEventStream();
		stream.push(errorMessage
			? { type: "error", reason: "error", error: message }
			: { type: "done", reason: "stop", message });
		return stream;
	};
	await session.bindExtensions({ mode: "print" });
	const agent: RunningAgent = {
		id: "test-agent", sessionId: session.sessionId, command: "side",
		inheritedContext: false, model: "lifecycle-test/test", modelLabel: "test",
		task: "do the task", invocation: "/side -s do the task", notifyMainAgent: true,
		dispatchBaseFingerprint: "[]", mainContextState: "will-squash", status: "running",
		startedAt: Date.now(), turnStartedAt: Date.now(), activeTools: new Map(),
		toolUses: 0, turnCount: 0, responseText: "", conversationMessages: [],
		session, finished: Promise.resolve(),
	};
	const deliveries: AgentResultMessage[] = [];
	const settlements: boolean[] = [];
	let shuttingDown = false;
	const idle = Promise.withResolvers<void>();
	const widget = {
		update: () => { if (agent.status === "idle") idle.resolve(); },
		addCompleted: () => undefined,
	} as unknown as UserAgentWidget;
	const pi = { sendMessage: (message: AgentResultMessage) => deliveries.push(message) } as unknown as ExtensionAPI;
	const unsubscribe = subscribeToChildSession(session, agent, widget);
	session.subscribe((event) => {
		if (event.type === "agent_settled") settlements.push(event.aborted);
	});
	return {
		agent, deliveries, settlements, session, modelRuntime,
		shutDown() { shuttingDown = true; },
		start() {
			agent.finished = runChildTurns(pi, () => shuttingDown, agent.task, session, agent, widget)
				.catch((error: unknown) => reportAgentFailure(pi, () => shuttingDown, agent, widget, error));
			return Promise.race([agent.finished, idle.promise]);
		},
		async dispose() {
			agent.retire?.();
			await agent.finished;
			unsubscribe();
			session.dispose();
			rmSync(directory, { recursive: true, force: true });
		},
	};
}

test("an abort after a successful response stays separate and the retained child can resume", async () => {
	let firstRun = true;
	const harness = await createHarness((pi) => {
		pi.on("agent_before_settle", (_event, ctx) => {
			if (!firstRun) return;
			firstRun = false;
			ctx.abort();
		});
	});
	try {
		await harness.start();
		expect(harness.settlements, "The real session must report cancellation after a successful response").toEqual([true]);
		expect(harness.session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
		expect(harness.deliveries, "A cancelled run must not auto-squash its successful-looking response").toEqual([]);
		expect(harness.agent.status).toBe("idle");
		expect(harness.agent.mainContextState).toBe("separate");
		expect(harness.agent.responseText).toBe("Run cancelled.\n\nAnswer 1");
		expect(harness.agent.resume).toBeFunction();
		harness.agent.resume!("finish the task");
		await harness.agent.finished;
		expect(harness.settlements).toEqual([true, false]);
		expect(harness.deliveries).toHaveLength(1);
		expect(harness.deliveries[0]?.details).toMatchObject({ ok: true, responseText: "Answer 2" });
	} finally {
		await harness.dispose();
	}
});

test.each([false, true])("detaching during post-response work ends the child without delivery or parking (squash=%s)", async (squash) => {
	let input: (data: string) => unknown;
	const harness = await createHarness((pi) => {
		pi.on("agent_before_settle", () => {
			input("\x1b[B");
			input("d");
			input("d");
		});
	});
	harness.agent.notifyMainAgent = squash;
	const detached: string[] = [];
	const widget = new UserAgentWidget(
		new Set([harness.agent]),
		(message) => harness.deliveries.push(message),
		(sessionId) => detached.push(sessionId),
		{ canDeliver: () => false, deliver: () => undefined },
		{ available: () => false, split: async () => { throw new Error("No pane in this test"); } },
	);
	widget.setUI({
		onTerminalInput: (handler: (data: string) => unknown) => { input = handler; return () => undefined; },
		getEditorText: () => "",
		setWidget: () => undefined,
	} as unknown as UIContext);
	try {
		await harness.start();
		expect(detached).toEqual([harness.session.sessionId]);
		expect(harness.settlements).toEqual([true]);
		expect(harness.deliveries).toEqual([]);
		expect(harness.agent.status, "A detached child must retire instead of parking for another instruction").not.toBe("idle");
		await harness.agent.finished;
		expect(harness.agent.resume).toBeUndefined();
	} finally {
		widget.dispose();
		await harness.dispose();
	}
});

test.each([false, true])("a successful run squashes once after all retries settle (retry=%s)", async (retry) => {
	const harness = await createHarness(undefined, (requestNumber) =>
		retry && requestNumber === 1 ? "429 rate limit exceeded" : undefined,
	);
	harness.session.setAutoRetryEnabled(retry);
	const deliveriesAtAgentEnd: number[] = [];
	harness.session.subscribe((event) => {
		if (event.type === "agent_end") deliveriesAtAgentEnd.push(harness.deliveries.length);
	});
	try {
		await harness.start();
		expect(deliveriesAtAgentEnd, "Low-level run endings must never deliver before settlement").toEqual(retry ? [0, 0] : [0]);
		expect(harness.settlements).toEqual([false]);
		expect(harness.deliveries).toHaveLength(1);
		expect(harness.deliveries[0]?.details).toMatchObject({ ok: true, responseText: retry ? "Answer 2" : "Answer 1" });
	} finally {
		await harness.dispose();
	}
});

test("queued follow-up work completes before one final delivery", async () => {
	let queued = false;
	const harness = await createHarness((pi) => {
		pi.on("agent_end", () => {
			if (queued) return;
			queued = true;
			pi.sendUserMessage("also check the follow-up", { deliverAs: "followUp" });
		});
	});
	try {
		await harness.start();
		expect(harness.settlements).toEqual([false]);
		expect(harness.agent.turnCount).toBe(2);
		expect(harness.deliveries).toHaveLength(1);
		expect(harness.deliveries[0]?.details).toMatchObject({ ok: true, responseText: "Answer 2" });
		expect(harness.deliveries[0]?.content).toContain("also check the follow-up");
	} finally {
		await harness.dispose();
	}
});

test("a non-cancelled error is not mistaken for successful settlement", async () => {
	const harness = await createHarness(undefined, () => "Invalid request");
	try {
		await harness.start();
		expect(harness.settlements).toEqual([false]);
		expect(harness.deliveries).toHaveLength(1);
		expect(harness.deliveries[0]?.details).toMatchObject({ ok: false, error: "Invalid request" });
	} finally {
		await harness.dispose();
	}
});

test("a pre-start interruption prevents the prompt and leaves the child available", async () => {
	const harness = await createHarness();
	harness.agent.interruptRequested = true;
	try {
		await harness.start();
		expect(harness.settlements).toEqual([]);
		expect(harness.session.messages).toEqual([]);
		expect(harness.deliveries).toEqual([]);
		expect(harness.agent.status).toBe("idle");
		expect(harness.agent.responseText).toBe("Interrupted by user.");
		harness.agent.resume!("start now");
		await harness.agent.finished;
		expect(harness.settlements).toEqual([false]);
		expect(harness.deliveries).toHaveLength(1);
	} finally {
		await harness.dispose();
	}
});

test("a pre-start detach ends without starting a prompt or parking", async () => {
	const harness = await createHarness();
	harness.agent.aborted = true;
	try {
		await harness.start();
		await harness.agent.finished;
		expect(harness.settlements).toEqual([]);
		expect(harness.session.messages).toEqual([]);
		expect(harness.deliveries).toEqual([]);
		expect(harness.agent.resume).toBeUndefined();
	} finally {
		await harness.dispose();
	}
});

test.each([false, true])("a chat that lost its connection takes a steering message and continues (squash=%s)", async (squash) => {
	const offline = "fetch failed: getaddrinfo ENOTFOUND chatgpt.com";
	const harness = await createHarness(undefined, (requestNumber) => (requestNumber <= 2 ? offline : undefined));
	harness.agent.notifyMainAgent = squash;
	harness.agent.mainContextState = squash ? "will-squash" : "separate";
	const plain = (_color: string, text: string) => text;
	const viewer = new AgentViewer(
		{ requestRender: () => undefined, terminal: { rows: 60 } } as never,
		harness.agent,
		{ fg: plain, bg: plain, bold: (text: string) => text } as unknown as Theme,
		() => undefined,
		{
			canSquashMainContext: () => false, canRebaseMainContext: () => false,
			herdrBlockReason: () => "no herdr in this test",
		} as never,
	);
	const screen = () => viewer.render(160).join("\n");
	const steer = async (message: string) => {
		const settled = harness.settlements.length + 1;
		viewer.handleInput("\r");
		expect(screen(), "Enter must open the steering input on a failed chat").toContain("✎ steer");
		for (const character of message) viewer.handleInput(character);
		viewer.handleInput("\r");
		for (let wait = 0; wait < 200 && harness.settlements.length < settled; wait += 1) await Bun.sleep(10);
		await Bun.sleep(10);
	};
	try {
		await harness.start();
		expect(screen()).toContain(offline);
		expect(screen()).toContain("failed");
		await steer("still offline");
		expect(screen(), "A second failure must show its error again").toContain(offline);
		await steer("back online");

		expect(harness.agent.responseText).toBe("Answer 3");
		expect(screen(), "A recovered chat must not keep its old error").not.toContain(offline);
		expect(
			harness.session.messages.filter((message) => message.role === "user").map((message) => JSON.stringify(message.content)),
			"The steered chat must continue the same conversation",
		).toEqual(["do the task", "still offline", "back online"].map((text) => JSON.stringify([{ type: "text", text }])));
		expect(harness.deliveries.map((message) => message.details.ok)).toEqual(squash ? [false, false, true] : []);
	} finally {
		viewer.dispose();
		await harness.dispose();
	}
});

test.each([false, true])("a chat that failed before Pi recorded its task still gets the task (squash=%s)", async (squash) => {
	const harness = await createHarness(undefined, undefined, "$SIDE_TEST_KEY_THAT_IS_NOT_SET");
	harness.agent.notifyMainAgent = squash;
	const userTexts = (messages: readonly { role: string; content?: unknown }[]) => messages
		.filter((message) => message.role === "user")
		.map((message) => (message.content as Array<{ text: string }>)[0]!.text);
	const settled = async (condition: () => boolean) => {
		for (let wait = 0; wait < 200 && !condition(); wait += 1) await Bun.sleep(10);
	};
	try {
		await harness.start();
		expect(harness.agent.error).toContain("No API key found");
		expect(harness.session.messages, "This failure must come before Pi records the task").toEqual([]);
		harness.agent.resume!("try again");
		await settled(() => harness.agent.error !== undefined);
		expect(harness.session.messages).toEqual([]);

		await harness.modelRuntime.setRuntimeApiKey("lifecycle-test", "now-logged-in");
		harness.agent.resume!("I logged in");
		await settled(() => harness.settlements.length > 0);
		await Bun.sleep(10);

		const sent = ["do the task", "try again", "I logged in"];
		expect(harness.agent.error).toBeUndefined();
		expect(userTexts(harness.session.messages), "The chat must get its task, then each message once, in order").toEqual(sent);
		const record = squash ? harness.deliveries.at(-1) : harness.agent.pendingSquashMessage;
		expect(record?.details.ok).toBe(true);
		for (const text of sent) expect(record?.content, "The main agent's record must show what the chat was sent").toContain(text);

		if (squash) return;
		harness.agent.resume!("one more thing");
		await settled(() => harness.settlements.length > 1);
		expect(userTexts(harness.session.messages)).toEqual([...sent, "one more thing"]);
	} finally {
		await harness.dispose();
	}
});

test("a turn that fails while Pi shuts down ends the chat instead of parking it", async () => {
	const harness = await createHarness(undefined, () => "fetch failed");
	harness.shutDown();
	try {
		await harness.start();
		const outcome = await Promise.race([harness.agent.finished.then(() => "ended"), Bun.sleep(200).then(() => "parked")]);
		expect(outcome, "A parked chat would keep Pi from quitting").toBe("ended");
		expect(harness.deliveries).toEqual([]);
	} finally {
		await harness.dispose();
	}
});
