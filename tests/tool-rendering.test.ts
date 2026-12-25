import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AssistantMessage, type AssistantMessageEventStream, createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import {
	createAgentSessionFromServices,
	createAgentSessionServices,
	initTheme,
	SessionManager,
	type ExtensionFactory,
	type ToolRendererResolver,
	type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import {
	type Component,
	getKeybindings,
	KeybindingsManager,
	setKeybindings,
	Text,
	type TUI,
	TUI_KEYBINDINGS,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { renderActivity } from "../agent-viewer.ts";
import { subscribeToChildSession } from "../runner.ts";
import type { AgentMessage, AgentStatus, RunningAgent, Theme, UIContext } from "../shared.js";
import { UserAgentWidget } from "../widget.ts";
import { withTemporaryAgentDir } from "./agent-dir.ts";

const codingAgentEntry = import.meta.resolve("@earendil-works/pi-coding-agent");
const { getThemeByName } = await import(
	new URL("./modes/interactive/theme/theme.js", codingAgentEntry).href
);

initTheme(undefined, false);

/**
 * Historical tool rendering in the agent overlay.
 *
 * Every test drives the real overlay: a child-session transcript goes in, and the
 * strings the user would see come out. Nothing here reaches into the renderer's
 * internals, so the module boundary stays the implementer's choice.
 */

const CSI_PATTERN = /\x1b\[[0-9;:?]*[ -/]*[@-~]/g;
const OSC_HYPERLINK_PATTERN = /\x1b\]8;[^\x07\x1b]*(?:\x07|\x1b\\)/g;
const RULE_ROW_PATTERN = /^─+$/;

/** Strips colour and hyperlink escapes so assertions read the visible text. */
function plain(text: string): string {
	return text.replace(OSC_HYPERLINK_PATTERN, "").replace(CSI_PATTERN, "");
}

/**
 * Keeps only the transcript rows of the overlay frame, with the border columns
 * removed. The overlay's own header and footer are excluded, so a footer that
 * reads "12 lines" can never be mistaken for a tool result summary.
 */
function transcriptRows(frame: string[]): string[] {
	const rows = frame
		.map(plain)
		.filter((line) => line.startsWith("│"))
		.map((line) => line.slice(2, -2).trimEnd());
	const ruleIndices = rows.flatMap((row, index) => (RULE_ROW_PATTERN.test(row) ? [index] : []));
	const first = ruleIndices.at(0);
	const last = ruleIndices.at(-1);
	if (first === undefined || last === undefined || last <= first)
		throw new Error("Overlay frame did not contain the expected header and footer rules");
	return rows.slice(first + 1, last).filter((row) => row.length > 0);
}

/** The same transcript rows as `transcriptRows`, but byte for byte: escapes and border kept. */
function rawTranscriptRows(frame: string[]): string[] {
	const framed = frame.filter((line) => plain(line).startsWith("│"));
	const inner = (line: string) => plain(line).slice(2, -2).trimEnd();
	const ruleIndices = framed.flatMap((line, index) => (RULE_ROW_PATTERN.test(inner(line)) ? [index] : []));
	const first = ruleIndices.at(0);
	const last = ruleIndices.at(-1);
	if (first === undefined || last === undefined || last <= first)
		throw new Error("Overlay frame did not contain the expected header and footer rules");
	return framed.slice(first + 1, last).filter((line) => inner(line).length > 0);
}

function identityTheme(): Theme {
	return {
		fg: (_color: string, text: string) => text,
		bg: (_color: string, text: string) => text,
		bold: (text: string) => text,
		italic: (text: string) => text,
		underline: (text: string) => text,
		inverse: (text: string) => text,
		strikethrough: (text: string) => text,
	} as unknown as Theme;
}

type ToolCallSpec = { id: string; name: string; arguments: Record<string, unknown> };

function assistantCalls(...calls: ToolCallSpec[]): AgentMessage {
	return {
		role: "assistant",
		content: calls.map((call) => ({ type: "toolCall", ...call })),
		timestamp: 1,
		stopReason: "toolUse",
	} as unknown as AgentMessage;
}

function assistantText(text: string): AgentMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		timestamp: 1,
		stopReason: "stop",
	} as unknown as AgentMessage;
}

function toolResult(spec: {
	toolCallId: string;
	toolName: string;
	text: string;
	details?: Record<string, unknown>;
	isError?: boolean;
}): AgentMessage {
	return {
		role: "toolResult",
		toolCallId: spec.toolCallId,
		toolName: spec.toolName,
		content: [{ type: "text", text: spec.text }],
		details: spec.details,
		isError: spec.isError ?? false,
		timestamp: 2,
	} as unknown as AgentMessage;
}

type Harness = {
	/** Transcript rows only, ANSI and overlay chrome removed. */
	rows: (width?: number) => string[];
	/** Transcript rows joined, ANSI and overlay chrome removed. */
	text: (width?: number) => string;
	/** Transcript rows exactly as drawn, escapes and border included. */
	rawRows: (width?: number) => string[];
	/** The whole overlay frame, ANSI removed, for layout assertions. */
	frame: (width?: number) => string[];
	/** The widget rows under the editor, ANSI removed. */
	widgetText: (width?: number) => string;
	/** The overlay's own count of transcript lines, read from its footer. */
	transcriptLineCount: (width?: number) => number;
	/** Sends one key to the open overlay. */
	press: (data: string) => void;
	/** The child shown, for moving it through its lifecycle while the overlay is open. */
	agent: RunningAgent;
};

/**
 * Opens the agent overlay on a child transcript, exactly as the user does:
 * arrow down to select the agent, Enter to open it.
 */
function buildHarness(
	messages: AgentMessage[],
	options: {
		status?: AgentStatus;
		latestFinalizedMessage?: AgentMessage;
		rows?: number;
		theme?: Theme;
		session?: NonNullable<RunningAgent["session"]>;
		requestRender?: () => void;
	} = {},
): Harness {
	// No extension draws any tool here, as in a child with no renderer installed.
	const session =
		options.session ??
		({
			isStreaming: false,
			agent: { state: { messages } },
			steer: async () => undefined,
			abort: async () => undefined,
			getContextUsage: () => undefined,
			extensionRunner: { resolveToolRenderers: () => undefined },
			getToolDefinition: () => undefined,
		} as unknown as NonNullable<RunningAgent["session"]>);
	const agent = {
		id: "user-1",
		sessionId: "session-1",
		command: "side",
		inheritedContext: true,
		model: "provider/model",
		modelLabel: "model",
		task: "inspect the repository",
		notifyMainAgent: false,
		status: options.status ?? "idle",
		startedAt: Date.now() - 1_000,
		turnStartedAt: Date.now() - 1_000,
		completedAt: Date.now(),
		activeTools: new Map<string, string>(),
		toolUses: 1,
		turnCount: 1,
		responseText: "done",
		conversationMessages: messages,
		latestFinalizedMessage: options.latestFinalizedMessage,
		session,
		finished: Promise.resolve(),
	} satisfies RunningAgent;

	const theme = options.theme ?? identityTheme();
	const tui = {
		terminal: { columns: 200, rows: options.rows ?? 400 },
		requestRender: options.requestRender ?? (() => undefined),
	} as unknown as TUI;
	let terminalInput = (_data: string): unknown => undefined;
	let widgetComponent: Component | undefined;
	let viewer: Component | undefined;
	const ui = {
		onTerminalInput: (handler: typeof terminalInput) => {
			terminalInput = handler;
			return () => undefined;
		},
		getEditorText: () => "",
		setWidget: (_key: string, content: unknown) => {
			if (typeof content === "function") widgetComponent = content(tui, theme);
		},
		custom: (
			factory: (
				tui: TUI,
				theme: Theme,
				keybindings: unknown,
				done: (result: "hide" | "detach") => void,
			) => Component,
		) => {
			return new Promise<"hide" | "detach">((resolve) => {
				viewer = factory(tui, theme, undefined, (result) => {
					viewer?.dispose?.();
					viewer = undefined;
					resolve(result);
				});
			});
		},
	} as unknown as UIContext;

	const widget = new UserAgentWidget(
		new Set([agent]),
		() => undefined,
		() => undefined,
		{ canDeliver: () => false, deliver: () => undefined },
		{ available: () => false, split: () => Promise.reject(new Error("no herdr")) },
	);
	widget.setUI(ui);
	widget.update();

	const openViewer = () => {
		if (viewer) return viewer;
		terminalInput("\x1b[B");
		terminalInput("\r");
		if (!viewer) throw new Error("Agent viewer did not open");
		return viewer;
	};

	return {
		rows: (width = 100) => transcriptRows(openViewer().render(width)),
		text: (width = 100) => transcriptRows(openViewer().render(width)).join("\n"),
		rawRows: (width = 100) => rawTranscriptRows(openViewer().render(width)),
		frame: (width = 100) => openViewer().render(width).map(plain),
		widgetText: (width = 120) => {
			if (!widgetComponent) throw new Error("Widget did not render");
			return widgetComponent.render(width).map(plain).join("\n");
		},
		transcriptLineCount: (width = 120) => {
			const frame = openViewer().render(width).map(plain);
			const footer = frame.slice(-3).join(" ");
			const match = footer.match(/(\d+) lines/);
			if (!match) throw new Error(`Overlay footer did not report a line count: ${footer}`);
			return Number.parseInt(match[1]!, 10);
		},
		press: (data: string) => openViewer().handleInput?.(data),
		agent,
	};
}

/** The exact string the overlay prints today, and must never print again. */
function argumentBlob(args: Record<string, unknown>): string {
	return JSON.stringify(args);
}

/**
 * A serialised argument object opens with `{"`, and the overlay truncates long
 * lines, so the head of the blob is the part that always survives. Use this
 * wherever the fixture content cannot contain that sequence on its own.
 */
const JSON_OBJECT_HEAD = '{"';

const APP_PATH = "/Users/giladbarnea/project/src/app.ts";
const READ_ARGS = { path: APP_PATH, offset: 10, limit: 20 };
const READ_CONTENT = Array.from({ length: 12 }, (_, index) => `line ${index + 1} of app.ts`).join(
	"\n",
);

/** A real unified patch, produced by Pi's own edit tool for a one-line change. */
const EDIT_PATCH = [
	"--- src/app.ts",
	"+++ src/app.ts",
	"@@ -1,6 +1,6 @@",
	" const a = 1;",
	"-const b = 2;",
	"+const b = 22;",
	" const c = 3;",
	" const d = 4;",
	" const e = 5;",
	" const f = 6;",
	"",
].join("\n");

const EDIT_DIFF = [
	" 1 const a = 1;",
	"-2 const b = 2;",
	"+2 const b = 22;",
	" 3 const c = 3;",
	" 4 const d = 4;",
	" 5 const e = 5;",
	" 6 const f = 6;",
].join("\n");

const EDIT_DETAILS = { diff: EDIT_DIFF, patch: EDIT_PATCH, firstChangedLine: 2 };

function readTranscript(): AgentMessage[] {
	return [
		assistantCalls({ id: "call-read", name: "read", arguments: READ_ARGS }),
		toolResult({ toolCallId: "call-read", toolName: "read", text: READ_CONTENT }),
	];
}

function editTranscript(path = APP_PATH): AgentMessage[] {
	return [
		assistantCalls({
			id: "call-edit",
			name: "edit",
			arguments: { path, edits: [{ oldText: "const b = 2;", newText: "const b = 22;" }] },
		}),
		toolResult({
			toolCallId: "call-edit",
			toolName: "edit",
			text: "Successfully replaced 1 block(s) in src/app.ts.",
			details: EDIT_DETAILS,
		}),
	];
}

describe("overlay tool rendering — the raw transcript is gone", () => {
	test("renders tool calls with Pi's strict real theme", () => {
		const theme = getThemeByName("dark");
		if (!theme) throw new Error("Pi's built-in dark theme is unavailable");

		expect(() => buildHarness(readTranscript(), { theme }).text()).not.toThrow();
	});

	test("a read call shows the tool and its path instead of a JSON argument blob", () => {
		const rendered = buildHarness(readTranscript()).text();

		expect(rendered).not.toContain(argumentBlob(READ_ARGS));
		expect(rendered).not.toContain(JSON_OBJECT_HEAD);
		expect(rendered.toLowerCase()).toContain("read");
		expect(rendered).toContain("src/app.ts");
	});

	test("the read result is summarised and previewed, not dumped", () => {
		const rendered = buildHarness(readTranscript()).text();

		expect(rendered).toMatch(/12 lines?/);
		expect(rendered).toContain("line 1 of app.ts");
	});

	test("the tool name is not printed twice as a bracketed result label", () => {
		const rendered = buildHarness(readTranscript()).text();

		expect(rendered).not.toContain("[read]");
	});

	test("a call and its result read as one block, with no message separator between them", () => {
		// The transcript separator is its own row, so match the row rather than the glyph:
		// a renderer is free to draw tree connectors and rules inside a block.
		expect(buildHarness(readTranscript()).rows()).not.toContain("───");
	});

	test("the activity row under the editor also drops the JSON blob", () => {
		const args = { pattern: "TODO", path: "src" };
		const call = assistantCalls({ id: "call-grep", name: "grep", arguments: args });
		const widgetText = buildHarness([call], {
			status: "running",
			latestFinalizedMessage: call,
		}).widgetText();

		expect(widgetText).not.toContain(argumentBlob(args));
		expect(widgetText).not.toContain(JSON_OBJECT_HEAD);
		expect(widgetText).toContain("grep");
		expect(widgetText).toContain("TODO");
	});
});

describe("overlay tool rendering — first-class tools", () => {
	test("grep reports its match count and says so plainly when there are none", () => {
		const matched = buildHarness([
			assistantCalls({ id: "c", name: "grep", arguments: { pattern: "TODO", path: "src" } }),
			toolResult({
				toolCallId: "c",
				toolName: "grep",
				text: "src/app.ts:12: // TODO one\nsrc/app.ts:40: // TODO two\nsrc/cli.ts:3: // TODO three",
			}),
		]).text();

		expect(matched).toContain("TODO");
		expect(matched).toMatch(/3 match(es)?/);

		const empty = buildHarness([
			assistantCalls({ id: "c", name: "grep", arguments: { pattern: "NOPE", path: "src" } }),
			toolResult({ toolCallId: "c", toolName: "grep", text: "" }),
		]).text();

		expect(empty).toMatch(/no matches/i);
	});

	test("find counts files and ls counts entries", () => {
		const found = buildHarness([
			assistantCalls({ id: "c", name: "find", arguments: { pattern: "*.ts", path: "src" } }),
			toolResult({ toolCallId: "c", toolName: "find", text: "src/app.ts\nsrc/cli.ts" }),
		]).text();

		expect(found).toMatch(/2 files?/);

		const listed = buildHarness([
			assistantCalls({ id: "c", name: "ls", arguments: { path: "src" } }),
			toolResult({ toolCallId: "c", toolName: "ls", text: "app.ts\ncli.ts\nlib/" }),
		]).text();

		expect(listed).toMatch(/3 entries/);
	});

	test("edit renders the applied diff from the stored patch, for a path that no longer exists", () => {
		const rendered = buildHarness(
			editTranscript("/Users/giladbarnea/project-that-never-existed/src/app.ts"),
		).text();

		expect(rendered).toContain("src/app.ts");
		expect(rendered).toContain("const b = 22;");
		expect(rendered).toContain("const b = 2;");
	});

	test("write shows the target path and the content it wrote", () => {
		const args = {
			path: APP_PATH,
			content: "export const answer = 42;\nexport default answer;\n",
		};
		const rendered = buildHarness([
			assistantCalls({ id: "c", name: "write", arguments: args }),
			toolResult({ toolCallId: "c", toolName: "write", text: "Wrote src/app.ts" }),
		]).text();

		expect(rendered).not.toContain(argumentBlob(args));
		expect(rendered).not.toContain(JSON_OBJECT_HEAD);
		expect(rendered).toContain("src/app.ts");
		expect(rendered).toContain("export const answer = 42;");
	});

	test("bash shows the command and its output", () => {
		const rendered = buildHarness([
			assistantCalls({ id: "c", name: "bash", arguments: { command: 'rg -n "TODO" src' } }),
			toolResult({ toolCallId: "c", toolName: "bash", text: "src/app.ts:12: // TODO one" }),
		]).text();

		expect(rendered).toContain('rg -n "TODO" src');
		expect(rendered).toContain("src/app.ts:12: // TODO one");
	});
});

describe("overlay tool rendering — pairing calls with results", () => {
	test("results pair by tool call id even when they arrive in the opposite order", () => {
		const rows = buildHarness([
			assistantCalls(
				{ id: "call-alpha", name: "read", arguments: { path: "/tmp/project/alpha.ts" } },
				{ id: "call-beta", name: "read", arguments: { path: "/tmp/project/beta.ts" } },
			),
			toolResult({
				toolCallId: "call-beta",
				toolName: "read",
				text: Array.from({ length: 3 }, (_, index) => `beta line ${index + 1}`).join("\n"),
			}),
			toolResult({
				toolCallId: "call-alpha",
				toolName: "read",
				text: Array.from({ length: 7 }, (_, index) => `alpha line ${index + 1}`).join("\n"),
			}),
		]).rows();

		const alphaIndex = rows.findIndex((row) => row.includes("alpha.ts"));
		const betaIndex = rows.findIndex((row) => row.includes("beta.ts"));
		expect(alphaIndex).toBeGreaterThanOrEqual(0);
		expect(betaIndex).toBeGreaterThanOrEqual(0);

		const boundary = Math.max(alphaIndex, betaIndex);
		const firstBlock = rows.slice(Math.min(alphaIndex, betaIndex), boundary).join("\n");
		const secondBlock = rows.slice(boundary).join("\n");
		const alphaBlock = alphaIndex < betaIndex ? firstBlock : secondBlock;
		const betaBlock = betaIndex < alphaIndex ? firstBlock : secondBlock;

		expect(alphaBlock).toMatch(/7 lines?/);
		expect(alphaBlock).not.toMatch(/3 lines?/);
		expect(betaBlock).toMatch(/3 lines?/);
		expect(betaBlock).not.toMatch(/7 lines?/);
	});

	test("a call that never produced a result still renders, without inventing one", () => {
		const rendered = buildHarness([
			assistantCalls({ id: "call-gamma", name: "read", arguments: { path: "/tmp/gamma.ts" } }),
		]).text();

		expect(rendered).toContain("gamma.ts");
		expect(rendered).not.toMatch(/\d+ lines?/);
	});
});

describe("overlay tool rendering — the overlay's width is the only width", () => {
	test("a diff stays inside the overlay even when the terminal is far wider", () => {
		const originalColumns = process.stdout.columns;
		const originalEnv = process.env.COLUMNS;
		process.stdout.columns = 400;
		process.env.COLUMNS = "400";
		try {
			const rendered = buildHarness(editTranscript()).text(80);
			expect(rendered).toContain("const b = 22;");
		} finally {
			process.stdout.columns = originalColumns;
			if (originalEnv === undefined) delete process.env.COLUMNS;
			else process.env.COLUMNS = originalEnv;
		}
	});

	test("no rendered line overflows the overlay frame", () => {
		const frame = buildHarness([
			...readTranscript(),
			assistantCalls({ id: "c", name: "bash", arguments: { command: `echo ${"x".repeat(300)}` } }),
			toolResult({ toolCallId: "c", toolName: "bash", text: "y".repeat(500) }),
		]).frame(72);

		for (const line of frame) expect(line.length).toBeLessThanOrEqual(72);
	});
});

describe("overlay tool rendering — unknown tools degrade gracefully", () => {
	test("an MCP tool with nested arguments renders its name and result without a JSON blob", () => {
		const args = {
			filters: { state: ["open", "in_progress"], assignee: null },
			limit: 25,
			query: "overlay rendering",
		};
		const rendered = buildHarness([
			assistantCalls({ id: "c", name: "mcp__linear__list_issues", arguments: args }),
			toolResult({
				toolCallId: "c",
				toolName: "mcp__linear__list_issues",
				text: "PI-14 Overlay tool rendering\nPI-15 Diff width",
			}),
		]).text();

		expect(rendered).not.toContain(argumentBlob(args));
		expect(rendered).not.toContain('{"filters"');
		expect(rendered).toContain("list_issues");
		expect(rendered).toContain("PI-14 Overlay tool rendering");
	});

	test("a custom tool shows its scalar arguments in readable form", () => {
		const args = { environment: "staging", replicas: 3 };
		const rendered = buildHarness([
			assistantCalls({ id: "c", name: "deploy_service", arguments: args }),
			toolResult({ toolCallId: "c", toolName: "deploy_service", text: "deployed" }),
		]).text();

		expect(rendered).not.toContain(argumentBlob(args));
		expect(rendered).not.toContain(JSON_OBJECT_HEAD);
		expect(rendered).toContain("deploy_service");
		expect(rendered).toContain("staging");
		expect(rendered).toContain("3");
		expect(rendered).toContain("deployed");
	});

	test("hostile argument shapes do not break rendering", () => {
		const harness = buildHarness([
			assistantCalls(
				{ id: "a", name: "weird_tool", arguments: {} },
				{ id: "b", name: "weird_tool", arguments: { nested: { deep: { deeper: [1, [2, [3]]] } } } },
				{ id: "c", name: "weird_tool", arguments: { blob: "z".repeat(5_000), nothing: null } },
			),
			toolResult({ toolCallId: "b", toolName: "weird_tool", text: "" }),
		]);

		expect(() => harness.text(64)).not.toThrow();
		expect(harness.text(64)).toContain("weird_tool");
	});
});

/** A Code Mode result as Pi 1.5.2 stores it: the script header, then the script's own output. */
function codemodeResult(output: string, isError: boolean): AgentMessage {
	const status = isError ? "Script failed" : "Script completed";
	return multiBlockResult("codemode", [`${status}\nWall time 0.1 seconds\nOutput:\n`, output], isError);
}

function multiBlockResult(toolName: string, texts: string[], isError: boolean): AgentMessage {
	return {
		role: "toolResult",
		toolCallId: "c",
		toolName,
		content: texts.map((text) => ({ type: "text", text })),
		isError,
		timestamp: 2,
	} as unknown as AgentMessage;
}

/** Distinct, environment-independent SGR codes per theme colour, so styling differences are visible bytes. */
function escapeTheme(): Theme {
	const code = (color: string) => [...color].reduce((sum, char) => (sum * 31 + char.charCodeAt(0)) % 216, 7) + 16;
	return {
		fg: (color: string, text: string) => `\x1b[38;5;${code(color)}m${text}\x1b[39m`,
		bg: (color: string, text: string) => `\x1b[48;5;${code(color)}m${text}\x1b[49m`,
		bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
		italic: (text: string) => `\x1b[3m${text}\x1b[23m`,
		underline: (text: string) => `\x1b[4m${text}\x1b[24m`,
		inverse: (text: string) => `\x1b[7m${text}\x1b[27m`,
		strikethrough: (text: string) => `\x1b[9m${text}\x1b[29m`,
	} as unknown as Theme;
}

describe("overlay tool rendering — results stored in several text blocks", () => {
	const codemodeCall = assistantCalls({ id: "c", name: "codemode", arguments: { code: "text(1)" } });

	test("a Code Mode script's printed output shows, not just its header", () => {
		const rendered = buildHarness([
			codemodeCall,
			codemodeResult("==> text 1/2 <==\nmarker_42\n==> text 2/2 <==\nmarker_43", false),
		]).text();

		expect(rendered).toContain("marker_42");
		expect(rendered).toContain("marker_43");
	});
});

/**
 * Failed generic-tool results, drawn byte for byte as the overlay drew them at 261bfe09
 * (`tests/fixtures/failure-preview-261bfe09.json`, recorded by running this block on that commit).
 * The failure preview is unchanged by design; its redesign is tracked separately.
 */
describe("overlay tool rendering — failure previews are unchanged from 261bfe09", () => {
	const recorded: Record<string, string[]> = JSON.parse(
		readFileSync(new URL("./fixtures/failure-preview-261bfe09.json", import.meta.url), "utf8"),
	);
	const progress = Array.from({ length: 12 }, (_, index) => `==> text ${index + 1}/12 <==\nprogress ${index}`).join("\n");
	const fixtures: Record<string, AgentMessage> = {
		"codemode error": codemodeResult(
			"Script error:\nError: broken_48\n    at <anonymous> (codemode.js:1:56)\n\nNo tool calls were made.",
			true,
		),
		"codemode progress then error": codemodeResult(
			`${progress}\n\nScript error:\nError: broken_48\n    at <anonymous> (codemode.js:1:200)\n\nNo tool calls were made.`,
			true,
		),
		"codemode header only": multiBlockResult("codemode", ["Script failed\nWall time 0.1 seconds\n"], true),
		"empty first block": multiBlockResult("mcp__linear__list_issues", ["", "Error: unauthorized\nretry later"], true),
		"multi-line single block": multiBlockResult(
			"mcp__linear__list_issues",
			["Error: unauthorized\n  token expired\n  re-run login"],
			true,
		),
		"no text": multiBlockResult("deploy_service", [], true),
	};

	test.each(Object.keys(fixtures))("%s", (name) => {
		const toolName = (fixtures[name] as unknown as { toolName: string }).toolName;
		const actual = buildHarness(
			[assistantCalls({ id: "c", name: toolName, arguments: { code: "text(1)" } }), fixtures[name]!],
			{ theme: escapeTheme() },
		).rawRows();

		expect(actual).toEqual(recorded[name]!);
	});
});

describe("overlay tool rendering — awkward transcripts", () => {
	test("assistant prose and a tool call in one message both survive", () => {
		const rendered = buildHarness([
			{
				role: "assistant",
				content: [
					{ type: "text", text: "Let me look at the entry point." },
					{ type: "toolCall", id: "call-read", name: "read", arguments: READ_ARGS },
				],
				timestamp: 1,
				stopReason: "toolUse",
			} as unknown as AgentMessage,
			toolResult({ toolCallId: "call-read", toolName: "read", text: READ_CONTENT }),
		]).text();

		expect(rendered).toContain("Let me look at the entry point.");
		expect(rendered).toContain("src/app.ts");
		expect(rendered).not.toContain(JSON_OBJECT_HEAD);
	});

	test("an image result never leaks its base64 payload into the transcript", () => {
		const payload = `iVBORw0KGgoAAAANSUhEUg${"A".repeat(2_000)}`;
		const rendered = buildHarness([
			assistantCalls({
				id: "c",
				name: "read",
				arguments: { path: "/Users/giladbarnea/project/diagram.png" },
			}),
			{
				role: "toolResult",
				toolCallId: "c",
				toolName: "read",
				content: [{ type: "image", data: payload, mimeType: "image/png" }],
				isError: false,
				timestamp: 2,
			} as unknown as AgentMessage,
		]).text();

		expect(rendered).not.toContain("iVBORw0KGgo");
		expect(rendered).toContain("diagram.png");
	});

	test("a result whose call is not in the transcript is still shown, not dropped", () => {
		const rendered = buildHarness([
			toolResult({
				toolCallId: "call-from-an-earlier-slice",
				toolName: "grep",
				text: "src/app.ts:12: // TODO one",
			}),
		]).text();

		expect(rendered).toContain("grep");
		expect(rendered).toContain("src/app.ts:12: // TODO one");
	});
});

describe("overlay tool rendering — failures read as failures", () => {
	test("a failed edit shows the error instead of a success summary", () => {
		const rendered = buildHarness([
			assistantCalls({
				id: "c",
				name: "edit",
				arguments: { path: APP_PATH, edits: [{ oldText: "missing", newText: "replacement" }] },
			}),
			toolResult({
				toolCallId: "c",
				toolName: "edit",
				text: "oldText not found in src/app.ts",
				isError: true,
			}),
		]).text();

		expect(rendered).toContain("oldText not found");
		expect(rendered).not.toContain("applied");
	});

	test.each([
		["no background writer", "Command timed out after 3 seconds", "✗ timeout 3s"],
		[
			"background writer",
			"Command timed out after 1 seconds. The shell exited with code 0 after 0 seconds, but background processes it started kept writing output until the timeout.",
			"✗ timeout 1s",
		],
	])("a timed-out bash call reads as a timeout (%s) and its footer leaves the body", (_label, footer, caption) => {
		const rendered = buildHarness([
			assistantCalls({ id: "c", name: "bash", arguments: { command: "npm run dev", timeout: 1 } }),
			toolResult({ toolCallId: "c", toolName: "bash", text: `server listening\n\n${footer}`, isError: true }),
		]).text();

		expect(rendered).toContain(caption);
		expect(rendered).not.toContain("✗ failed");
		expect(rendered).toContain("server listening");
		expect(rendered, "Expected the timeout footer out of the displayed body").not.toContain("Command timed out");
	});

	test("a successful bash call whose output ends in Pi's timeout sentence stays a success and keeps that line", () => {
		const line =
			"Command timed out after 1 seconds. The shell exited with code 0 after 0 seconds, but background processes it started kept writing output until the timeout.";
		const rendered = buildHarness([
			assistantCalls({ id: "c", name: "bash", arguments: { command: "tail -1 timeout.log" } }),
			toolResult({ toolCallId: "c", toolName: "bash", text: line }),
		]).text();

		expect(rendered).not.toContain("✗");
		expect(rendered, "Expected the successful output line to stay in the body").toContain("Command timed out after 1 seconds");
	});

	test("Pi's own bash tool timing out on a background writer reads as a timeout", async () => {
		const { createBashToolDefinition, SessionManager } = await import("@earendil-works/pi-coding-agent");
		const bash = createBashToolDefinition(process.cwd());
		const args = { command: "(while true; do echo tick; sleep 0.02; done) & exit 0", timeout: 1 };
		const piText = await bash
			.execute("c", args, undefined, undefined, { cwd: process.cwd(), sessionManager: SessionManager.inMemory(process.cwd()) } as never)
			.then(
				() => undefined,
				(error: Error) => error.message,
			);
		if (piText === undefined) throw new Error("Fixture defect: the background writer did not hit the timeout");

		const rendered = buildHarness([
			assistantCalls({ id: "c", name: "bash", arguments: args }),
			toolResult({ toolCallId: "c", toolName: "bash", text: piText, isError: true }),
		]).text();

		expect(rendered, `Pi's footer: ${JSON.stringify(piText.split("\n").at(-1))}`).toContain("✗ timeout 1s");
		expect(rendered).not.toContain("Command timed out");
	});
});

describe("activity line renders Markdown after cutting (pi-simple-team#76)", () => {
	// Zero-width, like real ANSI bold, so a styled fragment keeps its width.
	const bold = (text: string) => `\x1b[1m${text}\x1b[22m`;
	function boldTheme(): Theme {
		const theme = identityTheme();
		theme.bold = bold;
		return theme;
	}
	const filler = "x ".repeat(25);
	const activity = (text: string, truncation: "tail" | "middle", width = 40) => renderActivity({ text, truncation }, width, boldTheme());

	test.each([
		["Foo **bar ... baz", `Foo **bar ${filler}end** ${filler}baz`],
		["Foo **bar baz ... qux**", `Foo **bar baz ${filler}qux**`],
	])("a ** whose partner is cut off stays literal: %s", (_example, text) => {
		const line = activity(text, "middle");
		expect(line).not.toContain("\x1b[1m");
		expect(line).toStartWith("Foo **bar");
		expect(line).toContain("…");
	});

	test("a complete bold span on either side still renders: Foo **bar baz** ... qux", () => {
		expect(activity(`Foo **bar baz** ${filler}qux`, "middle")).toStartWith(`Foo ${bold("bar baz")}`);
		expect(activity(`Foo ${filler}**bar** qux`, "middle")).toEndWith(`${bold("bar")} qux`);
	});

	test("tail truncation cuts before rendering too", () => {
		const line = activity(`Foo **bar ${filler}baz**`, "tail");
		expect(line).not.toContain("\x1b[1m");
		expect(line).toStartWith("Foo **bar");
		expect(line).toEndWith("...");
	});

	test("a line that fits renders whole, as before", () => {
		expect(activity("Foo **bar** baz", "middle")).toBe(`Foo ${bold("bar")} baz`);
		expect(activity("Foo **bar**\n\nbaz", "tail")).toBe(`Foo ${bold("bar")} baz`);
	});

	test("a failed row's color reaches both sides of the cut; the marker stays dim", () => {
		const theme = boldTheme();
		theme.fg = (color: string, text: string) => `<${color}>${text}</${color}>`;
		const error = `Error: 503 **Service ${filler}Unavailable** retry later`;
		const middle = renderActivity({ text: error, truncation: "middle" }, 40, theme, "error");
		expect(middle).toMatch(/^<error>Error: 503 \*\*Service[^<]*<\/error><dim>…<\/dim><error>[^<]*retry later<\/error>$/);
		const tail = renderActivity({ text: error, truncation: "tail" }, 40, theme, "error");
		expect(tail).toMatch(/^<error>Error: 503 \*\*Service[^<]*<\/error><dim>\.\.\.<\/dim>$/);
		expect(renderActivity({ text: "Error: 503", truncation: "tail" }, 40, theme, "error")).toBe("<error>Error: 503</error>");
	});

	test("every width yields one line that fits", () => {
		const texts = [`Foo **bar baz** ${filler}qux`, `日本語 ${"全角 ".repeat(30)} 🚀 end`, `- item\n# heading ${filler}`];
		for (const text of texts) {
			for (const truncation of ["tail", "middle"] as const) {
				for (const width of [1, 2, 3, 4, 5, 9, 40, 80]) {
					const line = activity(text, truncation, width);
					expect(line, `${truncation} ${width} ${text}`).not.toContain("\n");
					expect(visibleWidth(line), `${truncation} ${width} ${text}`).toBeLessThanOrEqual(width);
				}
			}
		}
	});
});

describe("overlay tool rendering — bounded and stable", () => {
	test("activity formatting receives bounded text and preserves the requested ends", () => {
		const formatted: string[] = [];
		const theme = identityTheme();
		theme.fg = (_color, text) => { formatted.push(text); return text; };
		const text = `HEAD ${"x".repeat(50_000)} TAIL`;
		const tail = renderActivity({ text, truncation: "tail" }, 80, theme);
		expect(tail).toContain("HEAD");
		expect(tail).not.toContain("TAIL");
		expect(Math.max(...formatted.map((part) => part.length)), "Discarded text must not reach Markdown formatting").toBeLessThanOrEqual(4096);
		formatted.length = 0;
		const middle = renderActivity({ text, truncation: "middle" }, 80, theme);
		expect(middle).toContain("HEAD");
		expect(middle).toContain("TAIL");
		expect(middle).toContain("…");
		expect(middle.length).toBeLessThanOrEqual(80);
		expect(Math.max(...formatted.map((part) => part.length))).toBeLessThanOrEqual(4096);
	});

	test("redraw cost: Markdown formats only the text the line shows", () => {
		const formatted: string[] = [];
		const theme = identityTheme();
		theme.fg = (_color, text) => { formatted.push(text); return text; };
		const text = `HEAD ${"x ".repeat(25_000)} TAIL`;
		for (const truncation of ["tail", "middle"] as const) {
			formatted.length = 0;
			renderActivity({ text, truncation }, 80, theme);
			expect(Math.max(...formatted.map((part) => visibleWidth(part))), truncation).toBeLessThanOrEqual(80);
		}
	});

	test("a huge result does not become a huge transcript", () => {
		const hugeOutput = Array.from({ length: 5_000 }, (_, index) => `output line ${index}`).join(
			"\n",
		);
		const count = buildHarness([
			assistantCalls({ id: "c", name: "bash", arguments: { command: "yes | head -5000" } }),
			toolResult({ toolCallId: "c", toolName: "bash", text: hugeOutput }),
		]).transcriptLineCount();

		expect(count).toBeLessThan(400);
	});

	test("the output cap counts the rows drawn, not the lines stored", () => {
		// Long lines wrap inside the framed output block. A cap that counts stored lines
		// lets a command like `cat` on a minified file blow straight through it.
		const longLines = Array.from(
			{ length: 500 },
			(_, index) => `line ${index} ${"x".repeat(880)}`,
		).join("\n");
		const count = buildHarness([
			assistantCalls({ id: "c", name: "bash", arguments: { command: "cat bundle.min.js" } }),
			toolResult({ toolCallId: "c", toolName: "bash", text: longLines }),
		]).transcriptLineCount();

		expect(count).toBeLessThan(100);
	});

	test("a huge diff does not become a huge transcript", () => {
		const before = Array.from({ length: 3_000 }, (_, index) => `line ${index}`);
		const after = before.map((line) => `${line} changed`);
		const patch = [
			"--- src/big.ts",
			"+++ src/big.ts",
			`@@ -1,${before.length} +1,${after.length} @@`,
			...before.flatMap((line, index) => [`-${line}`, `+${after[index]}`]),
			"",
		].join("\n");
		const count = buildHarness([
			assistantCalls({
				id: "c",
				name: "edit",
				arguments: { path: "/Users/giladbarnea/project/src/big.ts", edits: [] },
			}),
			toolResult({
				toolCallId: "c",
				toolName: "edit",
				text: "Successfully replaced 3000 block(s) in src/big.ts.",
				details: { diff: "", patch, firstChangedLine: 1 },
			}),
		]).transcriptLineCount();

		expect(count).toBeLessThan(400);
	});

	test("rendering a finished agent twice produces identical output", async () => {
		const harness = buildHarness([assistantText("Here is what I found."), ...readTranscript()]);
		const first = harness.frame();
		await new Promise((resolve) => setTimeout(resolve, 550));
		const second = harness.frame();

		expect(second).toEqual(first);
	});
});

/**
 * A real child session whose only extension installs `resolver`, the way pi-pretty-bash and
 * pretty-codemode install theirs. The overlay must reach it through the child's own runner.
 */
async function childSessionWithRenderer(
	cwd: string,
	resolver: ToolRendererResolver | undefined,
	factory?: ExtensionFactory,
): Promise<NonNullable<RunningAgent["session"]>> {
	const services = await createAgentSessionServices({
		cwd,
		agentDir: process.env.PI_CODING_AGENT_DIR!,
		resourceLoaderOptions: {
			noExtensions: true,
			extensionFactories: [(pi) => {
				if (resolver) pi.registerToolRenderer(resolver);
				factory?.(pi);
			}],
		},
	});
	const { session } = await createAgentSessionFromServices({
		services,
		sessionManager: SessionManager.inMemory(cwd),
	});
	return session;
}

function registerRenderingFixture(name: string, renderers: ToolRenderers): ExtensionFactory {
	return (pi) => pi.registerTool({
		name, label: name, description: `${name} fixture`,
		parameters: { type: "object", properties: {} },
		execute: async () => { throw new Error("The overlay must not execute a tool"); },
		...renderers,
	});
}

/** Like pretty-codemode: a collapsed result shows counts, the expanded one the printed output. */
const codemodeRenderer: ToolRendererResolver = (name, next) =>
	name === "codemode"
		? {
				renderCall: () => new Text("codemode · print two records", 0, 0),
				renderResult: (result, options) =>
					new Text(
						options.expanded
							? result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n")
							: "2 records · 0.1s",
						0,
						0,
					),
			}
		: next();

const bashRenderer: ToolRendererResolver = (name, next) =>
	name === "bash"
		? {
				renderCall: (args: { command: string }) => new Text(`pretty-bash $ ${args.command}`, 0, 0),
				renderResult: (result, _options, _theme, context) =>
					new Text(
						`pretty-bash output: ${result.content[0]?.type === "text" ? result.content[0].text : ""} · ${context.durationMs}ms`,
						0,
						0,
					),
			}
		: next();

const CODEMODE_TRANSCRIPT = [
	assistantCalls({ id: "c", name: "codemode", arguments: { code: "// intent: print two records" } }),
	toolResult({ toolCallId: "c", toolName: "codemode", text: "FIRST_PRINTED\nSECOND_PRINTED" }),
];

/** Pi's default key for app.tools.expand. */
const CTRL_O = "\x0f";

describe("overlay tool rendering — a live child's installed renderers", () => {
	const originalKeybindings = getKeybindings();
	beforeAll(() => {
		setKeybindings(new KeybindingsManager({
			...TUI_KEYBINDINGS,
			"app.tools.expand": { defaultKeys: "ctrl+o", description: "Toggle tool output" },
		}));
	});
	afterAll(() => setKeybindings(originalKeybindings));

	test("the child’s registered team tool draws its own response and expands with Pi’s key", async () => {
		await withTemporaryAgentDir(async (cwd) => {
			const session = await childSessionWithRenderer(cwd, undefined, registerRenderingFixture("team_send_message", {
				renderCall: () => new Text("Team Send · atlas", 0, 0),
				renderResult: (_result, options) => new Text(options.expanded ? "Full message: check the synthetic index" : "Message to atlas", 0, 0),
			}));
			try {
				const harness = buildHarness([
					assistantCalls({ id: "send", name: "team_send_message", arguments: { targets: ["atlas"] } }),
					toolResult({ toolCallId: "send", toolName: "team_send_message", text: "Stored receipt" }),
				], { session });
				const collapsed = harness.text();
				expect(collapsed).toContain("Team Send · atlas");
				expect(collapsed).toContain("Message to atlas");
				expect(collapsed).not.toContain("Stored receipt");
				harness.press(CTRL_O);
				expect(harness.text()).toContain("Full message: check the synthetic index");
				harness.press(CTRL_O);
				expect(harness.text()).toBe(collapsed);
				harness.agent.status = "posted";
				expect(harness.text()).toContain("Stored receipt");
				expect(harness.text()).not.toContain("Team Send · atlas");
			} finally {
				session.dispose();
			}
		});
	});

	test.each(["team_status", "todo"])("%s keeps its original preview without a compatible renderer", async (name) => {
		await withTemporaryAgentDir(async (cwd) => {
			const renderers = name === "todo" ? { renderCall: () => new Text("PARENT_ONLY_SUBJECT", 0, 0) } : {};
			const session = await childSessionWithRenderer(cwd, undefined, registerRenderingFixture(name, renderers));
			try {
				const transcript = [
					assistantCalls({ id: "fixture", name, arguments: { id: 1 } }),
					toolResult({ toolCallId: "fixture", toolName: name, text: "Receipt for the child" }),
				];
				const preview = buildHarness(transcript).rawRows();
				const harness = buildHarness(transcript, { session });
				expect(harness.rawRows()).toEqual(preview);
				harness.press(CTRL_O);
				expect(harness.rawRows()).toEqual(preview);
			} finally {
				session.dispose();
			}
		});
	});

	test.each(["list_wakes", "cancel_wakes"])("the child’s registered %s draws its own row", async (name) => {
		await withTemporaryAgentDir(async (cwd) => {
			const session = await childSessionWithRenderer(cwd, undefined, registerRenderingFixture(name, {
				renderCall: () => new Text(`${name} header`, 0, 0),
				renderResult: () => new Text(`${name} body`, 0, 0),
			}));
			try {
				const harness = buildHarness([
					assistantCalls({ id: "wake", name, arguments: { all: true } }),
					toolResult({ toolCallId: "wake", toolName: name, text: "Stored receipt" }),
				], { session });
				const rendered = harness.text();
				expect(rendered).toContain(`${name} header`);
				expect(rendered).toContain(`${name} body`);
				expect(rendered).not.toContain("Stored receipt");
			} finally {
				session.dispose();
			}
		});
	});

	const CONTEXT_AND_CACHE_TOOLS = [
		"team_remove_teammates",
		"team_reload_teammates",
		"wake_when",
		"keep_cache_warm",
		"context_meter",
		"context_outline",
		"context_read",
		"edit_context",
	];

	test.each(CONTEXT_AND_CACHE_TOOLS)("%s draws the child’s call and result with the child’s renderer, not the parent’s", async (name) => {
		await withTemporaryAgentDir(async (cwd) => {
			const fixture = (owner: string) => registerRenderingFixture(name, {
				renderCall: (args: { subject?: string }) => new Text(`${owner} renderer call: ${args.subject}`, 0, 0),
				renderResult: (result) => new Text(`${owner} renderer result: ${result.content[0]?.type === "text" ? result.content[0].text : ""}`, 0, 0),
			});
			const transcript = (owner: string) => [
				assistantCalls({ id: "same-call", name, arguments: { subject: `${owner}_ONLY_SUBJECT` } }),
				toolResult({ toolCallId: "same-call", toolName: name, text: `${owner}_ONLY_RESULT` }),
			];
			const parent = await childSessionWithRenderer(cwd, undefined, fixture("PARENT"));
			const child = await childSessionWithRenderer(cwd, undefined, fixture("CHILD"));
			try {
				expect(buildHarness(transcript("PARENT"), { session: parent }).text()).toContain("PARENT renderer result: PARENT_ONLY_RESULT");
				const rendered = buildHarness(transcript("CHILD"), { session: child }).text();
				expect(rendered).toContain("CHILD renderer call: CHILD_ONLY_SUBJECT");
				expect(rendered).toContain("CHILD renderer result: CHILD_ONLY_RESULT");
				expect(rendered).not.toContain("PARENT");
			} finally {
				child.dispose();
				parent.dispose();
			}
		});
	});

	test.each(CONTEXT_AND_CACHE_TOOLS)("a %s renderer that throws while painting falls back to the overlay’s own row", async (name) => {
		await withTemporaryAgentDir(async (cwd) => {
			const session = await childSessionWithRenderer(cwd, undefined, registerRenderingFixture(name, {
				renderCall: () => new Text(`${name} header`, 0, 0),
				renderResult: () => ({ invalidate() {}, render: () => { throw new Error("paint failure"); } }),
			}));
			try {
				const transcript = [
					assistantCalls({ id: "fixture", name, arguments: { minutes: 20 } }),
					toolResult({ toolCallId: "fixture", toolName: name, text: "Stored receipt" }),
				];
				const preview = buildHarness(transcript).rawRows();
				const harness = buildHarness(transcript, { session });
				expect(harness.rawRows()).toEqual(preview);
				expect(harness.text()).toContain("Stored receipt");
			} finally {
				session.dispose();
			}
		});
	});

	test.each([
		["schedule_wake", "cancel_wakes"],
		["schedule_reminder", "cancel_reminders"],
	])("a scheduled %s row shows changed state when the child reports a cancellation", async (scheduleName, cancelName) => {
		await withTemporaryAgentDir(async (cwd) => {
			let state = "pending";
			const session = await childSessionWithRenderer(cwd, undefined, registerRenderingFixture(scheduleName, {
				renderCall: () => new Text("Schedule Wake", 0, 0),
				renderResult: () => ({ invalidate() {}, render: () => [`Reminder state: ${state}`] }),
			}));
			try {
				const harness = buildHarness([
					assistantCalls({ id: "schedule", name: scheduleName, arguments: { delayMinutes: 20 } }),
					toolResult({ toolCallId: "schedule", toolName: scheduleName, text: "Stored receipt" }),
				], { session, status: "running" });
				expect(harness.text()).toContain("Reminder state: pending");
				state = "cancelled";
				harness.agent.conversationMessages.push(
					assistantCalls({ id: "cancel", name: cancelName, arguments: { all: true } }),
					toolResult({ toolCallId: "cancel", toolName: cancelName, text: "Cancelled reminder" }),
				);
				const updated = harness.text();
				expect(updated).toContain("Reminder state: cancelled");
				expect(updated).not.toContain("Reminder state: pending");
			} finally {
				session.dispose();
			}
		});
	});

	test.each(["resolver", "settled paint", "pending paint"])("a failing %s leaves the rest of the viewer usable", async (surface) => {
		await withTemporaryAgentDir(async (cwd) => {
			const pending = surface === "pending paint";
			const brokenTool = pending ? "schedule_reminder" : "team_status";
			let attempts = 0;
			let timer: ReturnType<typeof setInterval> | undefined;
			let repaint: (() => void) | undefined;
			const component: Component = {
				invalidate() {},
				render() {
					attempts += 1;
					throw new Error("paint failure");
				},
			};
			const session = await childSessionWithRenderer(cwd, (name, next) => {
				if (name !== brokenTool) return next();
				if (surface === "resolver") {
					attempts += 1;
					throw new Error("resolver failure");
				}
				return {
					renderCall: (_args, _theme, context) => {
						if (!pending) return component;
						if (!context.isPartial) {
							clearInterval(timer);
							timer = undefined;
						}
						if (!context.executionStarted || !context.isPartial) return new Text("Not running", 0, 0);
						repaint = context.invalidate;
						timer ??= setInterval(repaint, 10);
						timer.unref();
						return component;
					},
				};
			}, registerRenderingFixture("team_send_message", {
				renderResult: (_result, options) => new Text(options.expanded ? "Neighbor details" : "Neighbor summary", 0, 0),
			}));
			try {
				let renderRequests = 0;
				const receipt = toolResult({ toolCallId: "broken", toolName: brokenTool, text: "Stored receipt for broken row" });
				const harness = buildHarness([
					assistantCalls({ id: "broken", name: brokenTool, arguments: {} }),
					...(pending ? [] : [receipt]),
					assistantCalls({ id: "neighbor", name: "team_send_message", arguments: {} }),
					toolResult({ toolCallId: "neighbor", toolName: "team_send_message", text: "Neighbor plain receipt" }),
				], { session, status: pending ? "running" : "idle", requestRender: () => { renderRequests += 1; } });
				if (pending) harness.agent.activeTools.set("broken", brokenTool);
				const firstView = harness.text();
				expect(firstView).toContain(pending ? brokenTool : "Stored receipt for broken row");
				expect(firstView).toContain("Neighbor summary");
				if (pending) {
					expect(repaint).toBeFunction();
					expect(timer).toBeUndefined();
					const requestsAfterFailure = renderRequests;
					repaint?.();
					expect(renderRequests).toBe(requestsAfterFailure);
					harness.agent.activeTools.clear();
					harness.agent.conversationMessages.push(receipt);
				}
				harness.agent.conversationMessages.push(assistantText("The viewer still draws new output"));
				harness.press(CTRL_O);
				const expanded = harness.text(120);
				expect(expanded).toContain("Stored receipt for broken row");
				expect(expanded).toContain("Neighbor details");
				expect(expanded).toContain("The viewer still draws new output");
				harness.press(CTRL_O);
				expect(harness.text()).toContain("Neighbor summary");
				harness.press("\x1b");
				repaint?.();
				expect(attempts).toBe(1);
				expect(timer).toBeUndefined();
			} finally {
				clearInterval(timer);
				session.dispose();
			}
		});
	});

	test("a live bash row is drawn by the renderer the child's session resolves, within the overlay width", async () => {
		await withTemporaryAgentDir(async (cwd) => {
			const session = await childSessionWithRenderer(cwd, bashRenderer);
			try {
				const harness = buildHarness(
					[
						assistantCalls({ id: "c", name: "bash", arguments: { command: "echo hi" } }),
						{
							...toolResult({ toolCallId: "c", toolName: "bash", text: "hi" }),
							durationMs: 1234,
						} as AgentMessage,
						assistantCalls({ id: "c2", name: "bash", arguments: { command: `echo ${"x".repeat(300)}` } }),
						toolResult({ toolCallId: "c2", toolName: "bash", text: "y".repeat(300) }),
					],
					{ session },
				);
				const rendered = harness.text();

				expect(rendered).toContain("pretty-bash $ echo hi");
				expect(rendered).toContain("pretty-bash output: hi · 1234ms");
				for (const line of harness.frame(80)) expect(visibleWidth(line)).toBe(80);
			} finally {
				session.dispose();
			}
		});
	});

	test("Pi's expand key toggles a live Code Mode row between its counts and its printed output", async () => {
		await withTemporaryAgentDir(async (cwd) => {
			const session = await childSessionWithRenderer(cwd, codemodeRenderer);
			try {
				const harness = buildHarness(CODEMODE_TRANSCRIPT, { session });
				expect(harness.text()).toContain("2 records · 0.1s");
				expect(harness.text()).not.toContain("FIRST_PRINTED");

				harness.press(CTRL_O);
				expect(harness.text()).toContain("FIRST_PRINTED");
				expect(harness.text()).toContain("SECOND_PRINTED");

				harness.press(CTRL_O);
				expect(harness.text()).not.toContain("FIRST_PRINTED");
			} finally {
				session.dispose();
			}
		});
	});

	test("a child renderer can refresh its row without new messages", async () => {
		await withTemporaryAgentDir(async (cwd) => {
			let preview = "Preparing preview";
			let refresh: (() => void) | undefined;
			const session = await childSessionWithRenderer(cwd, (name, next) => name === "codemode" ? {
				renderCall: (_args, _theme, context) => {
					refresh = context.invalidate;
					return new Text(preview, 0, 0);
				},
			} : next());
			try {
				const harness = buildHarness(CODEMODE_TRANSCRIPT, { session });
				expect(harness.text()).toContain("Preparing preview");
				preview = "Preview ready";
				refresh?.();
				expect(harness.text()).toContain("Preview ready");
			} finally {
				session.dispose();
			}
		});
	});

	test("a pending Bash row shows partial output and then replaces it with the final result", async () => {
		await withTemporaryAgentDir(async (cwd) => {
			const session = await childSessionWithRenderer(cwd, (name, next) => name === "bash" ? {
				renderCall: (_args, _theme, context) => new Text(context.executionStarted ? "Bash started" : "Bash waiting", 0, 0),
				renderResult: (result, options) => {
					const text = result.content[0]?.type === "text" ? result.content[0].text : "";
					return new Text(`${options.isPartial ? "running" : "done"}: ${text}`, 0, 0);
				},
			} : next());
			try {
				const harness = buildHarness([
					assistantCalls({ id: "c", name: "bash", arguments: { command: "printf 'WORKING'" } }),
				], { session, status: "running" });
				expect(harness.text()).toContain("Bash waiting");
				harness.agent.activeTools.set("c", "bash");
				harness.agent.liveToolUpdates = {
					revision: 1,
					partialResults: new Map([["c", { content: [{ type: "text", text: "IN_PROGRESS" }] }]]),
				};
				expect(harness.text()).toContain("Bash started");
				expect(harness.text()).toContain("running: IN_PROGRESS");
				harness.agent.activeTools.delete("c");
				harness.agent.conversationMessages.push(toolResult({ toolCallId: "c", toolName: "bash", text: "COMPLETED" }));
				const settled = harness.text();
				expect(settled).toContain("done: COMPLETED");
				expect(settled).not.toContain("IN_PROGRESS");
			} finally {
				session.dispose();
			}
		});
	});

	test.each(["bash", "schedule_reminder"])("closing the viewer stops a pending %s renderer timer and retires its redraw callback", async (toolName) => {
		await withTemporaryAgentDir(async (cwd) => {
			type Timer = ReturnType<typeof setInterval>;
			const timers = new Set<Timer>();
			const invalidations: (() => void)[] = [];
			let calls = 0;
			const renderers: ToolRenderers = {
				renderCall: (_args, _theme, context) => {
					calls += 1;
					const state = context.state as { timer?: Timer };
					if (context.executionStarted && context.isPartial && !state.timer) {
						const timer = setInterval(context.invalidate, 10);
						timer.unref();
						state.timer = timer;
						timers.add(timer);
						invalidations.push(context.invalidate);
					}
					if (!context.isPartial && state.timer) {
						clearInterval(state.timer);
						timers.delete(state.timer);
					}
					return new Text("Tool running", 0, 0);
				},
			};
			const session = toolName === "bash"
				? await childSessionWithRenderer(cwd, (name, next) => name === toolName ? renderers : next())
				: await childSessionWithRenderer(cwd, undefined, registerRenderingFixture(toolName, renderers));
			try {
				const harness = buildHarness([
					assistantCalls({ id: "c", name: toolName, arguments: {} }),
				], { session, status: "running" });
				harness.agent.activeTools.set("c", toolName);
				for (let attempt = 0; attempt < 5; attempt += 1) {
					expect(harness.text()).toContain("Tool running");
					harness.press("\x1b");
					await Promise.resolve();
				}
				expect(invalidations).toHaveLength(5);
				expect(timers.size).toBe(0);
				const callsAfterClose = calls;
				for (const invalidate of invalidations) invalidate();
				expect(calls).toBe(callsAfterClose);
				expect(harness.agent.activeTools.has("c")).toBe(true);
			} finally {
				for (const timer of timers) clearInterval(timer);
				session.dispose();
			}
		});
	});

	/** Like Pretty Bash: the row shows whatever of the command has arrived. */
	const statefulBash: ToolRendererResolver = (name, next) => name === "bash" ? {
		renderCall: (args: { command?: string }, _theme, context) =>
			new Text(`Bash ${context.executionStarted ? "started" : context.argsComplete ? "ready" : "writing"}${context.expanded ? " expanded" : ""}: ${args.command ?? ""}`, 0, 0),
		renderResult: (result, options) =>
			new Text(`${options.isPartial ? "running" : "done"}: ${result.content[0]?.type === "text" ? result.content[0].text.trim() : ""}`, 0, 0),
	} : next();

	/** A real child whose model writes its answer one step at a time, watched through the open overlay. */
	async function withStreamingChild(
		run: (child: Harness & {
			message: AssistantMessage;
			stream: AssistantMessageEventStream;
			/** Change the message as a provider does, and send the event. */
			write(type: string, change?: () => void): void;
			cwd: string;
		}) => Promise<void>,
		options: Parameters<typeof buildHarness>[1] & { past?: AgentMessage[] } = {},
	): Promise<void> {
		await withTemporaryAgentDir(async (cwd) => {
			// Without a retry, a broken-off message stays the newest one.
			writeFileSync(join(process.env.PI_CODING_AGENT_DIR!, "settings.json"), JSON.stringify({ retry: { enabled: false } }));
			const streams: AssistantMessageEventStream[] = [];
			const answer = (stopReason: AssistantMessage["stopReason"], content: AssistantMessage["content"]): AssistantMessage => ({
				role: "assistant", api: "streaming-api", provider: "streaming", model: "test", content, stopReason, timestamp: Date.now(),
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			});
			const session = await childSessionWithRenderer(cwd, statefulBash, (pi) => pi.registerProvider("streaming", {
				api: "streaming-api", baseUrl: "http://127.0.0.1:9", apiKey: "local-test-only",
				models: [{ id: "test", name: "test", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 1000 }],
				streamSimple: (_model, _context, requestOptions) => {
					const stream = createAssistantMessageEventStream();
					requestOptions?.signal?.addEventListener("abort", () => stream.push({ type: "error", reason: "aborted", error: answer("aborted", []) }));
					if (streams.push(stream) > 1) stream.push({ type: "done", reason: "stop", message: answer("stop", [{ type: "text", text: "All done." }]) });
					return stream;
				},
			}));
			const model = session.modelRuntime.getModel("streaming", "test");
			if (!model) throw new Error("Fixture defect: the streaming model did not load");
			await session.setModel(model);
			const harness = buildHarness([...(options.past ?? [])], { ...options, session, status: "running" });
			const unsubscribe = subscribeToChildSession(session, harness.agent, { update: () => undefined } as unknown as UserAgentWidget);
			const prompt = session.prompt("check the remotes");
			try {
				await until(() => streams.length === 1, "the model request");
				const stream = streams[0]!;
				const message = answer("toolUse", []);
				const write = (type: string, change?: () => void) => {
					change?.();
					stream.push({ type, contentIndex: message.content.length - 1, delta: "", content: "", toolCall: message.content.at(-1), partial: message } as never);
				};
				write("start");
				await run({ ...harness, message, stream, write, cwd });
			} finally {
				await session.abort();
				await prompt.catch(() => undefined);
				unsubscribe();
				session.dispose();
			}
		});
	}

	async function until(condition: () => boolean, what: string | (() => string)): Promise<void> {
		for (let wait = 0; wait < 300 && !condition(); wait += 1) await Bun.sleep(10);
		if (!condition()) throw new Error(`Timed out waiting for ${typeof what === "string" ? what : what()}`);
	}

	const showsRow = (child: Harness, row: string) =>
		until(() => child.rows().includes(row), () => `the row "${row}" in:\n${child.text()}`);
	const bashCall = (command?: string) => ({ type: "toolCall" as const, id: "call-1", name: "bash", arguments: command === undefined ? {} : { command } });

	test("a call has its row while the model still writes its input, and the row grows with it (#45)", async () => {
		await withStreamingChild(async (child) => {
			const { message, write } = child;
			write("text_start", () => message.content.push({ type: "text", text: "Let me" }));
			await showsRow(child, "Let me");
			write("text_delta", () => { message.content[0] = { type: "text", text: "Let me look." }; });
			write("toolcall_start", () => message.content.push(bashCall()));
			await showsRow(child, "Bash writing:");
			expect(child.rows()).toContain("Let me look.");
			write("toolcall_delta", () => Object.assign(message.content[1]!, bashCall("git remote")));
			await showsRow(child, "Bash writing: git remote");
			child.press(CTRL_O);
			write("toolcall_delta", () => Object.assign(message.content[1]!, bashCall("git remote -v")));
			await showsRow(child, "Bash writing expanded: git remote -v");
			expect(child.text().match(/git remote/g), "Expected the command in its row and nowhere else").toHaveLength(1);
			expect(child.text()).not.toContain("▍");
		});
	});

	test("a running call shows once, in its own row (#45)", async () => {
		await withStreamingChild(async (child) => {
			const { message, stream, write } = child;
			const command = "echo FIRST; until [ -e gate ]; do sleep 0.02; done; echo LAST";
			write("toolcall_start", () => message.content.push(bashCall()));
			write("toolcall_end", () => Object.assign(message.content[0]!, bashCall(command)));
			stream.push({ type: "done", reason: "toolUse", message });
			await showsRow(child, "running: FIRST");
			expect(child.rows().filter((row) => row !== "───" && !row.startsWith("[")), "Expected the prompt, the call and its output").toEqual([
				"check the remotes",
				`Bash started: ${command}`,
				"running: FIRST",
			]);
			writeFileSync(join(child.cwd, "gate"), "");
			await showsRow(child, "All done.");
			expect(child.text()).toContain("done: FIRST");
			expect(child.text()).not.toContain("▍");
		});
	});

	test("a call whose input breaks off keeps one row (#45)", async () => {
		await withStreamingChild(async (child) => {
			const { message, stream, write } = child;
			write("toolcall_start", () => message.content.push(bashCall("git rem")));
			await showsRow(child, "Bash writing: git rem");
			stream.push({ type: "error", reason: "error", error: { ...message, stopReason: "error", errorMessage: "connection lost" } });
			await showsRow(child, "Bash ready: git rem");
			expect(child.text().match(/git rem/g)).toHaveLength(1);
		});
	});

	const OWN_ROWS: ToolCallSpec[] = [
		{ id: "own", name: "read", arguments: { path: "/src/app.ts" } },
		{ id: "own", name: "edit", arguments: { path: "/src/app.ts" } },
		{ id: "own", name: "write", arguments: { path: "/src/app.ts", content: "one" } },
		{ id: "own", name: "grep", arguments: { pattern: "app.ts" } },
		{ id: "own", name: "bash", arguments: { command: "cat app.ts" } },
		{ id: "own", name: "deploy_service", arguments: { file: "app.ts" } },
	];

	test.each(OWN_ROWS)("Side's own $name row says \"no result\" only once none can come (#45)", (call) => {
		const harness = buildHarness([assistantCalls(call)], { status: "running" });
		expect(harness.text()).toContain("app.ts");
		expect(harness.text()).not.toContain("no result");
		expect(harness.text()).not.toMatch(/·\s*$/m);

		// Pi was killed while the tool ran, and the user went on.
		harness.agent.conversationMessages.push({ role: "user", content: "Go on", timestamp: 3 });
		expect(harness.text()).toContain("no result");

		harness.agent.conversationMessages.pop();
		harness.agent.status = "idle";
		expect(harness.text()).toContain("no result");
	});

	test("Side's own row says \"no result\" once its input broke off, not while it is written (#45)", async () => {
		await withStreamingChild(async (child) => {
			const { message, stream, write } = child;
			write("toolcall_start", () => message.content.push({ type: "toolCall", id: "call-1", name: "read", arguments: { path: "/src/app.ts" } }));
			await showsRow(child, "● Read /src/app.ts");
			stream.push({ type: "error", reason: "error", error: { ...message, stopReason: "error", errorMessage: "connection lost" } });
			await showsRow(child, "● Read /src/app.ts · no result");
		});
	});

	test("redraw cost: a message being written draws neither the transcript above it nor an extra frame", async () => {
		const drawn: string[] = [];
		const theme = identityTheme();
		theme.fg = (_color, text) => { drawn.push(text); return text; };
		let requestedFrames = 0;
		await withStreamingChild(async (child) => {
			// The widget under the editor asks for frames on its own clock; count only what drawing asks for.
			let framesFromDrawing = 0;
			const draw = () => {
				const before = requestedFrames;
				const rows = child.rows();
				framesFromDrawing += requestedFrames - before;
				return rows;
			};
			const { message, write } = child;
			write("toolcall_start", () => message.content.push(bashCall("echo")));
			await showsRow(child, "Bash writing: echo");
			expect(child.text()).toContain("line 1 of app.ts");
			drawn.length = 0;
			for (let step = 1; step <= 5; step += 1) {
				write("toolcall_delta", () => Object.assign(message.content[0]!, bashCall(`echo ${"x".repeat(step)}`)));
				await until(() => draw().includes(`Bash writing: echo ${"x".repeat(step)}`), `input step ${step}`);
			}
			expect(drawn.filter((text) => text.includes("of app.ts"))).toEqual([]);
			expect(framesFromDrawing).toBe(0);
		}, { theme, past: readTranscript(), requestRender: () => { requestedFrames += 1; } });
	});

	test("with only Pi's built-in bash renderer, a live bash row keeps the overlay's own view", async () => {
		await withTemporaryAgentDir(async (cwd) => {
			const session = await childSessionWithRenderer(cwd, undefined);
			try {
				const transcript = [
					assistantCalls({ id: "c", name: "bash", arguments: { command: 'rg -n "TODO" src' } }),
					toolResult({ toolCallId: "c", toolName: "bash", text: "src/app.ts:12: // TODO one" }),
				];
				const overlayOwnView = buildHarness(transcript).text();

				expect(buildHarness(transcript, { session }).text()).toBe(overlayOwnView);
			} finally {
				session.dispose();
			}
		});
	});

	test("once the child ends, its open overlay returns to its own view, which shows all printed output", async () => {
		await withTemporaryAgentDir(async (cwd) => {
			const session = await childSessionWithRenderer(cwd, codemodeRenderer);
			try {
				const harness = buildHarness(CODEMODE_TRANSCRIPT, { session });
				expect(harness.text()).toContain("2 records · 0.1s");

				harness.agent.status = "posted";
				const rendered = harness.text();
				expect(rendered).not.toContain("2 records · 0.1s");
				expect(rendered).toContain("FIRST_PRINTED");
			} finally {
				session.dispose();
			}
		});
	});
});
