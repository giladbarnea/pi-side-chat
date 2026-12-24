import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AgentSession,
	createAgentSessionFromServices,
	createAgentSessionServices,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { matchChildSessionFiles } from "../attach.ts";
import userAgents from "../index.ts";
import type { UIContext } from "../shared.ts";
import { withLaunchArgs, withTemporaryAgentDir } from "./agent-dir.ts";

/** One request of the side chat's model: the text it streamed, and the error that cut it off, if any. */
type ScriptedAnswer = {
	text?: string;
	error?: string;
	/** Call the look tool, or the finish tool, which ends the run. */
	toolCall?: "look" | "finish";
	/** Stop at the output limit. `early`: before the model's own limit, which makes Pi compact and retry. */
	length?: "full" | "early";
	/** Answer only when aborted. */
	hangs?: boolean;
	/** Answer once this resolves. */
	after?: Promise<void>;
};
type Script = { answers: ScriptedAnswer[]; mainRequests: string[]; sideRequests: string[] };

const OFFLINE = "getaddrinfo ENOTFOUND api.example.com";
const script: Script = { answers: [], mainRequests: [], sideRequests: [] };
(globalThis as Record<string, unknown>).failedChatScript = script;

/** The main agent runs on `main` and side chats on `side`, whose answers come from the script above. */
const MODELS_SOURCE = `
import * as ai from "@earendil-works/pi-ai";

export default function (pi) {
	const script = globalThis.failedChatScript;
	for (const name of ["look", "finish"]) pi.registerTool({ name, label: name, description: name, parameters: { type: "object", properties: {} },
		execute: async () => ({ content: [{ type: "text", text: "done" }], details: {}, terminate: name === "finish" }) });
	for (const [provider, apiKey] of [["scripted", "local-test-only"], ["locked", "$SIDE_TEST_LOGIN"]]) pi.registerProvider(provider, {
		api: provider + "-api", baseUrl: "http://127.0.0.1:9", apiKey,
		models: ["main", "side"].map((id) => ({ id, name: id, reasoning: false, input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 })),
		streamSimple: (model, context, options) => {
			script[model.id + "Requests"].push(JSON.stringify(context.messages.filter((message) => message.role !== "system")));
			const answer = model.id === "main" ? { text: "main answer" } : script.answers.shift();
			const stopReason = answer.hangs ? "aborted" : answer.error ? "error" : answer.length ? "length" : answer.toolCall ? "toolUse" : "stop";
			const message = { role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
				content: [...(answer.text ? [{ type: "text", text: answer.text }] : []),
					...(answer.toolCall ? [{ type: "toolCall", id: "call-" + Date.now(), name: answer.toolCall, arguments: {} }] : [])],
				stopReason, errorMessage: answer.error,
				usage: { input: 10, output: answer.length === "full" ? 1000 : 1, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
			const stream = ai.createAssistantMessageEventStream();
			const finish = () => stream.push(["error", "aborted"].includes(stopReason)
				? { type: "error", reason: stopReason, error: message }
				: { type: "done", reason: stopReason, message });
			if (answer.hangs) options.signal.addEventListener("abort", finish);
			else void Promise.resolve(answer.after).then(finish);
			return stream;
		},
	});
}
`;

const plainTheme = new Proxy({}, { get: () => (...parts: string[]) => parts.at(-1) });

/** What the user sees and types: the rows under the editor, the overlay, and the notices. */
function createScreen() {
	let input: (data: string) => unknown = () => undefined;
	let widget: Component | undefined;
	let overlay: Component | undefined;
	const notices: string[] = [];
	const tui = { requestRender: () => undefined, terminal: { rows: 60, columns: 160 } };
	const ui = {
		theme: plainTheme,
		notify: (message: string) => notices.push(message),
		onTerminalInput: (handler: typeof input) => {
			input = handler;
			return () => undefined;
		},
		getEditorText: () => "",
		confirm: async () => false,
		setWidget: (_key: string, content: unknown) => {
			widget = typeof content === "function" ? content(tui, plainTheme) : undefined;
		},
		custom: (factory: (...parts: unknown[]) => Component) =>
			new Promise((resolve) => {
				overlay = factory(tui, plainTheme, undefined, (action: unknown) => {
					overlay = undefined;
					resolve(action);
				});
			}),
	} as unknown as UIContext;
	return {
		ui,
		notices,
		rows: () => widget?.render(160).join("\n") ?? "",
		overlay: () => overlay?.render(160).join("\n") ?? "",
		/** Keys go to the overlay while it is open, else to the rows. */
		press: (...keys: string[]) => {
			for (const key of keys) overlay ? overlay.handleInput?.(key) : input(key);
		},
	};
}

type Screen = ReturnType<typeof createScreen>;
type MainSession = Screen & {
	session: AgentSession;
	switchedTo: string[];
	errors: string[];
	/** Send the side chat a message through its overlay, as the user does. */
	steer(message: string): Promise<void>;
};

async function openMain(cwd: string, sessionManager: SessionManager, withUI: boolean): Promise<MainSession> {
	const services = await createAgentSessionServices({
		cwd,
		agentDir: process.env.PI_CODING_AGENT_DIR!,
		resourceLoaderOptions: {
			additionalExtensionPaths: [process.argv.at(-1)!],
			extensionFactories: [userAgents],
		},
	});
	const model = services.modelRuntime.getModel("scripted", "main");
	if (!model) throw new Error("Fixture defect: the scripted models did not load");
	const { session } = await createAgentSessionFromServices({ services, sessionManager, model, thinkingLevel: "off" });
	const screen = createScreen();
	const switchedTo: string[] = [];
	const errors: string[] = [];
	await session.bindExtensions({
		mode: withUI ? "rpc" : "print",
		uiContext: withUI ? screen.ui : undefined,
		commandContextActions: {
			switchSession: async (file: string) => {
				switchedTo.push(file);
				return { cancelled: false };
			},
		} as never,
		onError: ({ error }) => errors.push(error),
	});
	return {
		...screen,
		session,
		switchedTo,
		errors,
		steer: async (message) => {
			screen.press("\x1b[B", "\r");
			await Bun.sleep(0);
			screen.press("\r", ...message, "\r", "\x1b");
			await Bun.sleep(0);
			screen.press("\x1b");
		},
	};
}

/** A main session that already had one exchange, so there is a context to leave alone. */
async function withMain(
	answers: ScriptedAnswer[],
	run: (main: MainSession, reopen: () => Promise<MainSession>) => Promise<void>,
	{ withUI = true, settings = {} }: { withUI?: boolean; settings?: Record<string, unknown> } = {},
): Promise<void> {
	const directory = mkdtempSync(join(tmpdir(), "pi-side-failed-chat-"));
	const models = join(directory, "models.ts");
	writeFileSync(models, MODELS_SOURCE);
	script.answers = [...answers];
	script.mainRequests = [];
	script.sideRequests = [];
	try {
		await withTemporaryAgentDir((cwd) =>
			withLaunchArgs(["-e", models], async () => {
				writeFileSync(join(process.env.PI_CODING_AGENT_DIR!, "settings.json"), JSON.stringify({ retry: { enabled: false }, ...settings }));
				let main = await openMain(cwd, SessionManager.create(cwd), withUI);
				const close = async () => {
					await main.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
					main.session.dispose();
				};
				try {
					await main.session.prompt("hello main");
					script.mainRequests = [];
					await run(main, async () => {
						const file = main.session.sessionManager.getSessionFile()!;
						await close();
						main = await openMain(cwd, SessionManager.open(file), withUI);
						return main;
					});
				} finally {
					await close();
				}
			}),
		);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

async function until(condition: () => boolean, what: string): Promise<void> {
	for (let wait = 0; wait < 500 && !condition(); wait += 1) await Bun.sleep(10);
	expect(condition(), `Timed out waiting for ${what}`).toBe(true);
	await Bun.sleep(30);
}

const failed = (main: MainSession, error = OFFLINE) => until(() => main.rows().includes(`Error: ${error}`), `the row to show "${error}"`);

/** The main agent's whole context, in memory and in its file, without the system prompt. */
function mainContext(main: MainSession): string[] {
	const text = (messages: readonly unknown[]) =>
		JSON.stringify(messages.filter((message) => (message as { role: string }).role !== "system"));
	const file = SessionManager.open(main.session.sessionManager.getSessionFile()!);
	return [text(main.session.messages), text(file.buildSessionContext().messages)];
}

/** The text of the one message a squash adds to the main agent's context. */
function squashedText(main: MainSession): string {
	const squashed = main.session.messages.filter((message) => message.role === "custom");
	expect(squashed, "Expected exactly one message from the side chat").toHaveLength(1);
	return (squashed[0] as { content: string }).content;
}

/** The main session as a rebase left it in its file: what the main agent reads, and nothing about a failure anywhere. */
function rebasedTexts(main: MainSession): string[] {
	const file = SessionManager.open(main.switchedTo[0]!);
	expect(JSON.stringify(file.getEntries())).not.toMatch(
		/ENOTFOUND|Half an ans|First half|terminated|too long|overloaded|errorMessage/,
	);
	return file.buildSessionContext().messages.filter((message) => message.role !== "system").map((message) => {
		if (message.role === "compactionSummary") return "(summary)";
		const content = (message as { content: string | Array<{ text: string }> }).content;
		return typeof content === "string" ? content : content[0]!.text;
	});
}

function squashOf(...turns: Array<[role: "user" | "assistant", text: string]>): string {
	return [
		"The user has dispatched a background sub-agent with a task. The sub-agent is done. The following is the back and forth between them:",
		'<user_agent model="scripted/side" inherited_context="true">',
		...turns.flatMap(([role, text], index) => {
			const tag = role === "user" ? "user_message" : "assistant_response";
			return [`  <${tag} i=${index + 1}>`, `  ${text}`, `  </${tag}>`];
		}),
		"</user_agent>",
	].join("\n");
}

/** Start again in the same main session and bring the side chat back. */
async function closeAndAttach(main: MainSession, reopen: () => Promise<MainSession>): Promise<MainSession> {
	main.press("\x1b[B", "\r");
	await Bun.sleep(0);
	const id = /[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/.exec(main.overlay())![0];
	const reopened = await reopen();
	await reopened.session.prompt(`/side-attach ${id}`);
	expect(reopened.notices).toEqual([]);
	return reopened;
}

afterEach(() => {
	delete process.env.SIDE_TEST_LOGIN;
});
afterEach(() => expect(script.answers, "Every scripted answer should have been used").toEqual([]));

describe("a failed side chat is the user's concern", () => {
	for (const flag of ["-s ", ""])
		test(`/side ${flag}: failures in a row add nothing to the main agent's context, and the row shows each`, async () => {
			await withMain([{ error: OFFLINE }, { text: "Half an ans", error: "terminated" }], async (main) => {
				const before = mainContext(main);
				await main.session.prompt(`/side ${flag}-m side audit the parser`);
				await failed(main);
				expect(mainContext(main), "The failure must not reach the main agent").toEqual(before);
				expect(main.rows()).toMatch(/✗ Side chats[^]*✗ \/side.*failed/);
				expect(main.rows(), "A chat that sent nothing must not claim it did").not.toContain("into context");

				await main.steer("try again");
				await failed(main, "terminated");
				expect(mainContext(main)).toEqual(before);
				expect(script.mainRequests, "A failure must not start a turn of the main agent").toEqual([]);
			});
		});

	test("-s: once a retry succeeds, the main agent gets the clean result, once", async () => {
		await withMain(
			[{ text: "Let me look", toolCall: "look" }, { text: "Half an ans", error: OFFLINE }, { error: "terminated" }, { text: "The parser is fine" }],
			async (main) => {
				await main.session.prompt("/side -s -m side audit the parser");
				await failed(main);
				await main.steer("go on");
				await failed(main, "terminated");
				await main.steer("and now?");
				await until(() => script.mainRequests.length > 0, "the main agent's turn");

				expect(squashedText(main)).toBe(
					squashOf(["user", "audit the parser"], ["user", "go on"], ["user", "and now?"], ["assistant", "The parser is fine"]),
				);
				expect(script.mainRequests).toHaveLength(1);
				expect(script.mainRequests[0]).not.toMatch(/ENOTFOUND|terminated|Half an ans/);
				expect(main.rows()).toContain("squashed messages into context");
			},
		);
	});

	test("s: once a retry succeeds, it squashes the clean result", async () => {
		await withMain([{ text: "Half an ans", error: OFFLINE }, { text: "The parser is fine" }], async (main) => {
			await main.session.prompt("/side -m side audit the parser");
			await failed(main);
			await main.steer("go on");
			await until(() => main.rows().includes("The parser is fine"), "the answer");
			expect(script.mainRequests).toEqual([]);

			main.press("\x1b[B", "s");
			await until(() => script.mainRequests.length > 0, "the main agent's turn");
			expect(squashedText(main)).toBe(squashOf(["user", "audit the parser"], ["user", "go on"], ["assistant", "The parser is fine"]));
			expect(script.mainRequests[0]).not.toMatch(/ENOTFOUND|Half an ans/);
		});
	});

	test("r: once a retry succeeds, it rebases the conversation without the failed request", async () => {
		await withMain([{ text: "Half an ans", error: OFFLINE }, { text: "The parser is fine" }], async (main) => {
			await main.session.prompt("/side -m side audit the parser");
			await failed(main);
			await main.steer("go on");
			await until(() => main.rows().includes("The parser is fine"), "the answer");

			main.press("\x1b[B", "r");
			expect(main.switchedTo).toHaveLength(1);
			expect(rebasedTexts(main)).toEqual(["hello main", "main answer", "audit the parser", "go on", "The parser is fine"]);
		});
	});

	test("a chat that failed before Pi closed comes back failed: nothing to squash until it answers", async () => {
		await withMain([{ text: "Half an ans", error: OFFLINE }, { text: "The parser is fine" }], async (first, reopen) => {
			const before = mainContext(first);
			await first.session.prompt("/side -m side audit the parser");
			await failed(first);
			const main = await closeAndAttach(first, reopen);
			expect(mainContext(main), "Closing Pi must not deliver the failure").toEqual(before);
			expect(main.rows()).toMatch(new RegExp(`✗ /side.*failed[^]*Error: ${OFFLINE}`));
			main.press("\x1b[B", "s", "r", "\x1b");
			await Bun.sleep(30);
			expect(mainContext(main)).toEqual(before);

			await main.steer("go on");
			await until(() => main.rows().includes("The parser is fine"), "the answer");
			main.press("\x1b[B", "s");
			await until(() => script.mainRequests.length > 0, "the main agent's turn");
			expect(squashedText(main)).toBe(squashOf(["user", "audit the parser"], ["user", "go on"], ["assistant", "The parser is fine"]));
		});
	});

	test("without a UI, a /side that cannot start reports its error to Pi, not to the main agent", async () => {
		await withMain(
			[],
			async (main) => {
				const before = mainContext(main);
				await main.session.prompt("/side -m no-such-model audit the parser");
				expect(main.errors).toEqual(['Model "no-such-model" not found in the live model catalog.']);
				expect(mainContext(main)).toEqual(before);
			},
			{ withUI: false },
		);
	});
});

/** Pi compacts only when there is more than the recent part it keeps, so these settings let a short test chat be compacted. */
const COMPACTS = { compaction: { enabled: true, reserveTokens: 100, keepRecentTokens: 1 } };
/** One for the inherited messages, one for the current turn. */
const SUMMARIES = [{ text: "a summary" }, { text: "a summary" }];
const TOO_LONG = "prompt is too long: 213462 tokens > 200000 maximum";
const CUT_OFF = "Response was truncated before completion.";

type Ending = {
	answers: ScriptedAnswer[];
	settings?: Record<string, unknown>;
	/** What the user sees when it counts as a failure. */
	error?: string;
	/** Text that stays in the record as the answer to the message it followed. */
	kept?: string;
};

const FAILURES: Record<string, Ending> = {
	"an error after part of an answer": { answers: [{ text: "Half an ans", error: OFFLINE }], error: OFFLINE },
	"an error after a tool call": { answers: [{ text: "Let me look", toolCall: "look" }, { error: OFFLINE }], error: OFFLINE },
	"an error that Pi's own retry meets again": {
		answers: [{ text: "Half an ans", error: "503 overloaded" }, { error: "503 overloaded" }],
		settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } },
		error: "503 overloaded",
	},
	"a prompt that is too long, with nothing to compact": { answers: [{ error: TOO_LONG }], error: TOO_LONG },
	"a prompt that is too long after a tool call": { answers: [{ text: "Let me look", toolCall: "look" }, { error: TOO_LONG }], error: TOO_LONG },
	"a prompt that is too long, whose compaction fails": { answers: [{ error: TOO_LONG }, { error: "no summary" }], settings: COMPACTS, error: TOO_LONG },
	"a prompt that is still too long after compaction": { answers: [{ error: TOO_LONG }, ...SUMMARIES, { error: TOO_LONG }], settings: COMPACTS, error: TOO_LONG },
	"an answer cut off at the output limit": { answers: [{ text: "First half", length: "full" }], error: CUT_OFF, kept: "First half" },
	"a cut-off answer with nothing to compact": { answers: [{ text: "First half", length: "early" }], error: CUT_OFF, kept: "First half" },
	"a cut-off answer whose compaction fails": { answers: [{ text: "First half", length: "early" }, { error: "no summary" }], settings: COMPACTS, error: CUT_OFF, kept: "First half" },
	"an empty answer after a tool call": { answers: [{ text: "Let me look", toolCall: "look" }, {}], error: "Side chat returned no text response" },
	"a tool that ends the run without an answer": { answers: [{ text: "Let me look", toolCall: "look" }, { toolCall: "finish" }], error: "Side chat returned no text response" },
};

const SUCCESSES: Record<string, Ending> = {
	"a plain answer": { answers: [{ text: "The lexer is fine" }] },
	"an answer after Pi's own retry": {
		answers: [{ text: "Half an ans", error: "503 overloaded" }, { text: "The lexer is fine" }],
		settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } },
	},
	"an answer after Pi compacted a prompt that was too long": { answers: [{ error: TOO_LONG }, ...SUMMARIES, { text: "The lexer is fine" }], settings: COMPACTS },
	"an answer after Pi compacted a cut-off one": { answers: [{ text: "First half", length: "early" }, ...SUMMARIES, { text: "The lexer is fine" }], settings: COMPACTS },
	"a tool that ends the run, called with the answer": { answers: [{ text: "The lexer is fine", toolCall: "finish" }] },
};

describe("every way a run can end", () => {
	const firstTurn: Array<["user" | "assistant", string]> = [["user", "audit the parser"], ["assistant", "The parser is fine"]];
	const FAILURE_WORDS = /Let me look|Half an ans|First half|too long|overloaded|ENOTFOUND|truncated|and the lexer/;
	const mainGotIt = () => until(() => script.mainRequests.length > 0, "the main agent's turn");

	/** Press s or r on a failed chat whose first answer was good: that turn goes in, and nothing of the failed try. */
	const bringsInTheFirstTurn = async (main: MainSession, key: string, error: string, toolResults: string[] = []) => {
		main.press("\x1b[B");
		expect(main.rows()).toContain(key === "s" ? "s squash" : "s squash · r rebase");
		main.press(key);
		if (key === "s") {
			await mainGotIt();
			expect(squashedText(main)).toBe(squashOf(...firstTurn));
			expect(script.mainRequests[0]).not.toMatch(FAILURE_WORDS);
			expect(main.rows(), "The row keeps saying what failed").toContain(`Error: ${error}`);
			expect(main.rows()).toContain("failed · squashed messages into context");
			return;
		}
		expect(main.switchedTo).toHaveLength(1);
		expect(rebasedTexts(main)).toEqual(["hello main", "main answer", "audit the parser", "The parser is fine", ...toolResults]);
	};

	for (const [name, { answers, settings, error, kept }] of Object.entries(FAILURES)) {
		const compacted = answers.includes(SUMMARIES[0]!);
		const keptTurn = kept ? [["assistant", kept] as ["assistant", string]] : [];

		test(`${name}, with -s: only the user sees it, and a later answer arrives clean`, async () => {
			await withMain([...answers, { text: "All fine" }], async (main) => {
				const before = mainContext(main);
				await main.session.prompt("/side -s -m side audit the parser");
				await failed(main, error);
				expect(mainContext(main), "The failure must not reach the main agent").toEqual(before);
				expect(main.rows()).toMatch(/✗ \/side.*failed/);
				expect(script.mainRequests).toEqual([]);

				await main.steer("go on");
				await mainGotIt();
				expect(squashedText(main)).toBe(squashOf(["user", "audit the parser"], ...keptTurn, ["user", "go on"], ["assistant", "All fine"]));
			}, { settings });
		});

		test(`${name}, with no earlier answer: s and r stay off, also once Pi was closed and the chat attached`, async () => {
			await withMain([...answers, { text: "All fine" }], async (first, reopen) => {
				const before = mainContext(first);
				await first.session.prompt("/side -m side audit the parser");
				const showsOnlyTheFailure = async (main: MainSession) => {
					await failed(main, error);
					main.press("\x1b[B");
					expect(main.rows()).toMatch(/✗ \/side.*failed/);
					expect(main.rows()).not.toMatch(/s squash|r rebase/);
					main.press("s", "r");
					await Bun.sleep(30);
					expect(mainContext(main), "The failure must not reach the main agent").toEqual(before);
					expect([main.switchedTo, script.mainRequests]).toEqual([[], []]);

					main.press("\r");
					await Bun.sleep(0);
					expect(main.overlay(), "The chat must show why it stopped").toContain(error!);
					if (kept) expect(main.overlay(), "The cut-off text must stay readable").toContain(kept);
					main.press("\x1b");
					await Bun.sleep(0);
					main.press("\x1b");
				};
				await showsOnlyTheFailure(first);
				const main = await closeAndAttach(first, reopen);
				await showsOnlyTheFailure(main);

				await main.steer("go on");
				await until(() => main.rows().includes("All fine"), "the answer");
				main.press("\x1b[B", "s");
				await mainGotIt();
				expect(squashedText(main)).toBe(squashOf(["user", "audit the parser"], ...keptTurn, ["user", "go on"], ["assistant", "All fine"]));
			}, { settings });
		});

		for (const key of ["s", "r"])
			for (const attached of [false, true])
				test(`${name}, after a good answer: ${key} brings in what came before the failed try${attached ? ", also once attached" : ""}`, async () => {
					await withMain([{ text: "The parser is fine" }, ...answers], async (first, reopen) => {
						const before = mainContext(first);
						await first.session.prompt("/side -m side audit the parser");
						await until(() => first.rows().includes("The parser is fine"), "the first answer");
						await first.steer("and the lexer?");
						await failed(first, error);
						const main = attached ? await closeAndAttach(first, reopen) : first;
						await failed(main, error);
						expect(mainContext(main), "Nothing goes in before the user asks").toEqual(before);
						// Once Pi compacted an attached chat, Side can't tell which main context it started from, so r stays off.
						if (attached && compacted && key === "r") return;
						await bringsInTheFirstTurn(main, key, error!);
					}, { settings });
				});
	}

	for (const key of ["s", "r"])
		for (const attached of [false, true]) {
			const where = attached ? ", also once attached" : "";

			test(`a message sent while the chat still answers, whose request fails: ${key} brings in the good answer before it${where}`, async () => {
				const sent = Promise.withResolvers<void>();
				await withMain([{ text: "The parser is fine", after: sent.promise }, { error: OFFLINE }], async (first, reopen) => {
					await first.session.prompt("/side -m side audit the parser");
					await until(() => script.answers.length === 1, "the first request");
					await first.steer("and the lexer?");
					sent.resolve();
					await failed(first);
					await bringsInTheFirstTurn(attached ? await closeAndAttach(first, reopen) : first, key, OFFLINE);
				});
			});

			test(`a good answer beside a tool that ended the run, then a failure: ${key} brings in that answer${where}`, async () => {
				await withMain([{ text: "The parser is fine", toolCall: "finish" }, { error: OFFLINE }], async (first, reopen) => {
					await first.session.prompt("/side -m side audit the parser");
					await until(() => first.rows().includes("The parser is fine") && first.rows().includes("idle"), "the first answer");
					await first.steer("and the lexer?");
					await failed(first);
					await bringsInTheFirstTurn(attached ? await closeAndAttach(first, reopen) : first, key, OFFLINE, ["done"]);
				});
			});
		}

	for (const key of ["s", "r"])
		for (const attached of [false, true])
			test(`a cut-off answer, then the rest after "continue": ${key} brings in both halves${attached ? ", also once attached" : ""}`, async () => {
				await withMain([{ text: "First half", length: "early" }, { text: "Second half" }], async (first, reopen) => {
					await first.session.prompt("/side -m side audit the parser");
					await failed(first, CUT_OFF);
					await first.steer("continue");
					await until(() => first.rows().includes("Second half"), "the second half");
					const main = attached ? await closeAndAttach(first, reopen) : first;
					main.press("\x1b[B", key);
					if (key === "s") {
						await mainGotIt();
						expect(squashedText(main)).toBe(
							squashOf(["user", "audit the parser"], ["assistant", "First half"], ["user", "continue"], ["assistant", "Second half"]),
						);
						return;
					}
					const texts = SessionManager.open(main.switchedTo[0]!).buildSessionContext().messages.map((message) => JSON.stringify(message));
					expect(texts.filter((text) => /First half|Second half/.test(text))).toHaveLength(2);
				});
			});

	test("a chat that Pi compacted, then attached: s brings in every message, and the chat shows its whole conversation", async () => {
		await withMain([{ text: "The parser is fine" }, { error: TOO_LONG }, ...SUMMARIES, { text: "The lexer is fine" }], async (first, reopen) => {
			await first.session.prompt("/side -m side audit the parser");
			await until(() => first.rows().includes("The parser is fine"), "the first answer");
			await first.steer("and the lexer?");
			await until(() => first.rows().includes("The lexer is fine"), "the second answer");
			const main = await closeAndAttach(first, reopen);
			main.press("\x1b[B");
			expect(main.rows()).not.toContain("r rebase");
			main.press("\r");
			await Bun.sleep(0);
			expect(main.overlay()).toContain("The parser is fine");
			main.press("\x1b");
			await Bun.sleep(0);
			main.press("s");
			await mainGotIt();
			expect(squashedText(main)).toBe(squashOf(...firstTurn, ["user", "and the lexer?"], ["assistant", "The lexer is fine"]));
		}, { settings: COMPACTS });
	});

	test("a message that Pi refuses after a good answer: s brings in that answer, and still does once the chat goes on", async () => {
		process.env.SIDE_TEST_LOGIN = "local-test-only";
		await withMain([{ text: "The parser is fine", toolCall: "finish" }, { text: "The lexer is fine" }], async (main) => {
			await main.session.prompt("/side -m locked/side audit the parser");
			await until(() => main.rows().includes("The parser is fine") && main.rows().includes("idle"), "the first answer");
			delete process.env.SIDE_TEST_LOGIN;
			await main.session.modelRuntime.refreshProviderAvailability("locked", new AbortController().signal);
			await main.steer("and the lexer?");
			await until(() => main.rows().includes("No API key found"), "the refusal");
			main.press("\x1b[B");
			expect(main.rows()).toContain("s squash · r rebase");
			main.press("\x1b");
			process.env.SIDE_TEST_LOGIN = "local-test-only";
			await main.session.modelRuntime.refreshProviderAvailability("locked", new AbortController().signal);
			await main.steer("go on");
			await until(() => main.rows().includes("The lexer is fine"), "the answer");
			main.press("\x1b[B", "s");
			await mainGotIt();
			expect(squashedText(main).replace("locked/side", "scripted/side")).toBe(
				squashOf(...firstTurn, ["user", "and the lexer?"], ["user", "go on"], ["assistant", "The lexer is fine"]),
			);
		});
	});

	test("a message sent during a tool call, whose request fails: what the chat said beside the tool is no answer, also once attached", async () => {
		const sent = Promise.withResolvers<void>();
		await withMain([{ text: "Let me look", toolCall: "look", after: sent.promise }, { error: OFFLINE }], async (first, reopen) => {
			await first.session.prompt("/side -m side audit the parser");
			await until(() => script.answers.length === 1, "the first request");
			await first.steer("and the lexer?");
			sent.resolve();
			await failed(first);
			first.press("\x1b[B");
			expect(first.rows()).not.toMatch(/s squash|r rebase/);
			first.press("\x1b");
			const main = await closeAndAttach(first, reopen);
			main.press("\x1b[B");
			expect(main.rows()).not.toMatch(/s squash|r rebase/);
		});
	});

	for (const [name, { answers, settings }] of Object.entries(SUCCESSES))
		test(`${name} counts as a success and arrives clean`, async () => {
			await withMain(answers, async (main) => {
				await main.session.prompt("/side -s -m side audit the lexer");
				await mainGotIt();
				expect(squashedText(main)).toBe(squashOf(["user", "audit the lexer"], ["assistant", "The lexer is fine"]));
				expect(main.rows()).toMatch(/✓ \/side.*completed/);
			}, { settings });
		});

	for (const [name, { answers, settings }] of Object.entries(SUCCESSES))
		test(`${name}: r brings in the conversation without the tries that Pi itself repeated`, async () => {
			await withMain(answers, async (main) => {
				await main.session.prompt("/side -m side audit the lexer");
				await until(() => main.rows().includes("The lexer is fine"), "the answer");
				main.press("\x1b[B", "r");
				const before = settings === COMPACTS ? ["(summary)"] : ["hello main", "main answer"];
				const after = answers.some((answer) => answer.toolCall) ? ["done"] : [];
				expect(rebasedTexts(main)).toEqual([...before, "audit the lexer", "The lexer is fine", ...after]);
			}, { settings });
		});

	for (const [name, answer] of Object.entries({ "a request": { hangs: true }, "a request that already failed once": { error: "503 overloaded" } } as Record<string, ScriptedAnswer>))
		test(`Pi closing during ${name} delivers nothing, and the attached chat shows no answer of the main agent`, async () => {
			await withMain([answer], async (first, reopen) => {
				const before = mainContext(first);
				await first.session.prompt("/side -s -m side audit the parser");
				await until(() => script.answers.length === 0, "the request");
				const main = await closeAndAttach(first, reopen);
				expect(main.rows()).not.toMatch(/main answer|s squash/);
				if (answer.error) expect(main.rows()).toMatch(/✗ \/side.*failed[^]*Error: 503 overloaded/);
				main.press("\x1b[B", "s", "r");
				await Bun.sleep(30);
				expect(mainContext(main)).toEqual(before);
				expect([main.switchedTo, script.mainRequests]).toEqual([[], []]);
			}, { settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 60_000 } } });
		});

	test("Pi killed before the first answer: the attached chat goes on with its own model, not the main agent's", async () => {
		await withMain([{ hangs: true }, { text: "The parser is fine" }], async (first, reopen) => {
			await first.session.prompt("/side -m side audit the parser");
			await until(() => script.answers.length === 1, "the request");
			const { sessionManager } = first.session;
			const [chat] = matchChildSessionFiles("", sessionManager.getSessionDir()).filter(({ sessionId }) => sessionId !== sessionManager.getSessionId());
			const fileWhenKilled = readFileSync(chat!.file);
			const main = await reopen();
			// Closing Pi in order records the request as aborted; a killed Pi leaves the file as it was.
			writeFileSync(chat!.file, fileWhenKilled);
			await main.session.prompt(`/side-attach ${chat!.sessionId}`);
			await main.steer("go on");
			await until(() => main.rows().includes("The parser is fine"), "the answer of the chat's own model");
		});
	});

	test("Pi closing after it refused the task for a missing login: the attached chat is failed, and gets its task with the next message", async () => {
		await withMain([{ text: "The parser is fine" }], async (first, reopen) => {
			const before = mainContext(first);
			await first.session.prompt("/side -m locked/side audit the parser");
			await until(() => first.rows().includes("No API key found"), "the refusal");
			process.env.SIDE_TEST_LOGIN = "local-test-only";
			const main = await closeAndAttach(first, reopen);
			expect(main.rows(), "The main agent's own answer is not the side chat's").not.toContain("main answer");
			expect(main.rows()).toMatch(/✗ \/side.*failed/);
			main.press("\x1b[B", "s", "r", "\x1b");
			await Bun.sleep(30);
			expect(mainContext(main)).toEqual(before);
			expect([main.switchedTo, script.mainRequests]).toEqual([[], []]);

			await main.steer("go on");
			await until(() => main.rows().includes("The parser is fine"), "the answer of the chat's own model");
			main.press("\x1b[B", "s");
			await mainGotIt();
			expect(squashedText(main).replace("locked/side", "scripted/side")).toBe(
				squashOf(["user", "audit the parser"], ["user", "go on"], ["assistant", "The parser is fine"]),
			);
			expect(script.sideRequests[0], "The chat must get its task").toContain("concurrently with the main session. audit the parser");
		});
	});
});
