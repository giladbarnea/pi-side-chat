import { describe, test } from "bun:test";
import assert from "node:assert/strict";
import { scanAgentCommandLine } from "../command-line.ts";
import { computeAgentColorSpans } from "../editor-coloring.ts";
import { createEditorHarness, outsideMultiplexers } from "./editor-harness.ts";
import { insideFakeHerdrPane } from "./herdr-fake.ts";

const SGR_OPEN: Record<string, string> = {
	accent: "\x1b[38;5;110m",
	syntaxType: "\x1b[38;5;111m",
	syntaxString: "\x1b[38;5;112m",
	error: "\x1b[38;5;113m",
};
const SGR_CLOSE = "\x1b[39m";
const CURSOR_OPEN = "\x1b[7m";
const CURSOR_CLOSE = "\x1b[0m";

function createMarkingThemeFg(usedColors: Set<string>): (color: string, text: string) => string {
	return (color, text) => {
		const open = SGR_OPEN[color];
		if (open === undefined)
			throw new Error(`Coloring used a color outside the approved theme palette: ${color}`);
		usedColors.add(color);
		return `${open}${text}${SGR_CLOSE}`;
	};
}

function colored(color: keyof typeof SGR_OPEN, text: string): string {
	return `${SGR_OPEN[color]}${text}${SGR_CLOSE}`;
}

function describeTokens(
	line: string,
): { semantic: string; text: string; option: string }[] | undefined {
	return scanAgentCommandLine(line)?.tokens.map((token) => ({
		semantic: token.semantic,
		text: line.slice(token.start, token.end),
		option: token.option.semanticId,
	}));
}

describe("scanAgentCommandLine — shared semantic representation", () => {
	test("classifies leading options and their values with source spans", () => {
		const line = "/side -m gpt56s --thinking high fix the bug";
		const scan = scanAgentCommandLine(line);
		assert.ok(scan);
		assert.equal(scan.command, "side");
		assert.equal(scan.commandEnd, "/side".length);
		assert.deepEqual(describeTokens(line), [
			{ semantic: "option", text: "-m", option: "model" },
			{ semantic: "value", text: "gpt56s", option: "model" },
			{ semantic: "option", text: "--thinking", option: "thinking" },
			{ semantic: "value", text: "high", option: "thinking" },
		]);
	});

	test("classifies options and their values after the prose flip as misplaced", () => {
		assert.deepEqual(describeTokens("/side fix the bug -m gpt56s soon"), [
			{ semantic: "misplaced-option", text: "-m", option: "model" },
			{ semantic: "misplaced-value", text: "gpt56s", option: "model" },
		]);
	});

	test("a misplaced value that is itself a recognized option gets its own misplaced-option token", () => {
		assert.deepEqual(describeTokens("/side fix --thinking --offline now"), [
			{ semantic: "misplaced-option", text: "--thinking", option: "thinking" },
			{ semantic: "misplaced-option", text: "--offline", option: "offline" },
		]);
	});

	test("classifies blocked options, including a blocked option's value", () => {
		assert.deepEqual(describeTokens("/side --continue fix it"), [
			{ semantic: "blocked", text: "--continue", option: "continue" },
		]);
		assert.deepEqual(describeTokens("/side --theme ./theme.json fix it"), [
			{ semantic: "blocked", text: "--theme", option: "theme" },
			{ semantic: "blocked", text: "./theme.json", option: "theme" },
		]);
	});

	test("a quoted value span keeps its surrounding quotes", () => {
		assert.deepEqual(describeTokens('/side --system-prompt "be terse" go'), [
			{ semantic: "option", text: "--system-prompt", option: "system-prompt" },
			{ semantic: "value", text: '"be terse"', option: "system-prompt" },
		]);
	});

	test("quoted and escaped prose never produces semantic tokens", () => {
		assert.deepEqual(describeTokens('/side "do -m x" now'), []);
		assert.deepEqual(describeTokens("/side \\-m hi"), []);
	});

	test("recognizes only exact agent command lines", () => {
		assert.equal(scanAgentCommandLine("hello -m x"), undefined);
		assert.equal(scanAgentCommandLine("/sides fix it"), undefined);
		assert.equal(scanAgentCommandLine("/side-isolated fix it"), undefined);
		assert.equal(scanAgentCommandLine("/agent fix it"), undefined, "The old /agent command is no longer this extension's");
	});
});

describe("computeAgentColorSpans — theme-variable palette", () => {
	test("maps semantic tokens onto theme colors", () => {
		assert.deepEqual(computeAgentColorSpans("/side -m gpt56s fix"), [
			{ start: 0, end: 5, color: "accent" },
			{ start: 6, end: 8, color: "syntaxType" },
			{ start: 9, end: 15, color: "syntaxString" },
		]);
	});

	test("returns undefined for non-agent lines", () => {
		assert.equal(computeAgentColorSpans("write -m fix"), undefined);
	});
});

describe("editor semantic coloring", () => {
	test("paints command, option, and value tokens and keeps prose plain", async () => {
		const usedColors = new Set<string>();
		const harness = await createEditorHarness(undefined, [], [], [], {
			themeFg: createMarkingThemeFg(usedColors),
		});
		harness.type("/side --thinking high fix it");
		const rendered = harness.renderRaw();
		const expected = `${colored("accent", "/side")} ${colored("syntaxType", "--thinking")} ${colored("syntaxString", "high")} fix it${CURSOR_OPEN} ${CURSOR_CLOSE}`;
		assert.ok(
			rendered.includes(expected),
			`Expected semantic coloring with plain prose.\nRendered:\n${JSON.stringify(rendered)}`,
		);
		assert.equal(harness.editor.getText(), "/side --thinking high fix it");
	});

	test("outside a multiplexer, neither its flags nor Herdr's places are colored", () => outsideMultiplexers(async () => {
		const harness = await createEditorHarness(undefined, [], [], [], {
			themeFg: createMarkingThemeFg(new Set()),
		});
		for (const args of ["-h pane audit", "--herdr tab audit", "-h workspace audit", "--tmux audit", "audit -h tab"]) {
			harness.editor.setText(`/side ${args}`);
			assert.ok(harness.renderRaw().includes(`${colored("accent", "/side")} ${args}`), harness.renderRaw());
		}
	}));

	test("Herdr places stay optional and explicit valid places keep their value color (#25)", () => insideFakeHerdrPane("w1:p1", async () => {
		for (const option of ["-h", "--herdr"]) {
			for (const place of ["", "pane", "tab", "workspace"]) {
				const usedColors = new Set<string>();
				const harness = await createEditorHarness(undefined, [], [], [], {
					themeFg: createMarkingThemeFg(usedColors),
				});
				harness.type(`/side ${option}${place ? ` ${place}` : ""} audit`);
				const rendered = harness.renderRaw();
				assert.ok(rendered.includes(colored("syntaxType", option)), rendered);
				assert.equal(usedColors.has("error"), false, `Optional ${option} must not require a place: ${rendered}`);
				if (place) assert.ok(rendered.includes(`${colored("syntaxString", place)} audit`), rendered);
			}
			const bare = await createEditorHarness(undefined, [], [], [], {
				themeFg: createMarkingThemeFg(new Set()),
			});
			bare.type(`/side ${option}`);
			assert.ok(bare.renderRaw().includes(colored("syntaxType", option)));
			assert.ok(!bare.renderRaw().includes(SGR_OPEN.error), "A bare Herdr option must not use the error color");
		}
	}));

	test("paints options and values typed after the prose flip as errors", async () => {
		const harness = await createEditorHarness(undefined, [], [], [], {
			themeFg: createMarkingThemeFg(new Set()),
		});
		harness.type("/side fix -m gpt56s then");
		const rendered = harness.renderRaw();
		const expected = `${colored("accent", "/side")} fix ${colored("error", "-m")} ${colored("error", "gpt56s")} then`;
		assert.ok(
			rendered.includes(expected),
			`Expected misplaced option and value to render as errors.\nRendered:\n${JSON.stringify(rendered)}`,
		);
	});

	test("paints unsupported continuation and print options as errors", async () => {
		for (const option of ["-c", "--continue", "-p", "--print"]) {
			const harness = await createEditorHarness(undefined, [], [], [], {
				themeFg: createMarkingThemeFg(new Set()),
			});
			harness.type(`/side ${option} fix`);
			assert.ok(harness.renderRaw().includes(`${colored("error", option)} fix`));
		}
	});

	test("uses canonical model resolution to accept IDs and aliases and reject unknown values", async () => {
		const models = [{ provider: "openai-codex", id: "gpt-5.6-sol", name: "gpt56s" }];
		for (const value of ["openai-codex/gpt-5.6-sol", "gpt56s"]) {
			const harness = await createEditorHarness(undefined, models, [], [], {
				themeFg: createMarkingThemeFg(new Set()),
			});
			harness.type(`/side -m ${value} fix`);
			assert.ok(harness.renderRaw().includes(`${colored("syntaxString", value)} fix`));
		}

		for (const value of ["openai-codex/gpt-5.6-so", "no-such-model"]) {
			const harness = await createEditorHarness(undefined, models, [], [], {
				themeFg: createMarkingThemeFg(new Set()),
			});
			harness.type(`/side -m ${value} fix`);
			assert.ok(
				harness.renderRaw().includes(`${colored("error", value)} fix`),
				`Expected the non-exact model ${value} to use the error color`,
			);
		}
	});

	test("uses Pi's canonical thinking-level parser to reject invalid values", async () => {
		const harness = await createEditorHarness(undefined, [], [], [], {
			themeFg: createMarkingThemeFg(new Set()),
		});
		harness.type("/side --thinking ultra fix");
		assert.ok(harness.renderRaw().includes(`${colored("error", "ultra")} fix`));
	});

	test("validates provider and tool values against their live catalogs", async () => {
		const models = [{ provider: "openai-codex", id: "gpt-5.6-sol" }];
		const tools = [{ name: "read", description: "Read files" }];
		for (const { input, value, color } of [
			{ input: "--provider openai-codex", value: "openai-codex", color: "syntaxString" },
			{ input: "--provider unknown", value: "unknown", color: "error" },
			{ input: "--tools read", value: "read", color: "syntaxString" },
			{ input: "--tools read,missing", value: "read,missing", color: "error" },
		] as const) {
			const harness = await createEditorHarness(undefined, models, tools, [], {
				themeFg: createMarkingThemeFg(new Set()),
			});
			harness.type(`/side ${input} fix`);
			assert.ok(harness.renderRaw().includes(`${colored(color, value)} fix`));
		}
	});

	test("validates +name/-name tool selections with Pi's tool-list rules", async () => {
		const tools = [
			{ name: "read", description: "Read files" },
			{ name: "grep", description: "Search files" },
		];
		for (const { input, value, color } of [
			{ input: "--tools +grep,-read", value: "+grep,-read", color: "syntaxString" },
			{ input: "-t -read", value: "-read", color: "syntaxString" },
			{ input: "--tools +missing", value: "+missing", color: "error" },
			{ input: "--tools +grep,read", value: "+grep,read", color: "error" },
			{ input: "--tools +gr*", value: "+gr*", color: "error" },
			{ input: "--exclude-tools -read", value: "-read", color: "error" },
		] as const) {
			const harness = await createEditorHarness(undefined, [], tools, [], {
				themeFg: createMarkingThemeFg(new Set()),
			});
			harness.type(`/side ${input} fix`);
			assert.ok(
				harness.renderRaw().includes(`${colored(color, value)} fix`),
				`Expected ${input} to paint its value as ${color}. Rendered:\n${harness.renderRaw()}`,
			);
		}
	});

	test("paints a quoted value with its quotes", async () => {
		const harness = await createEditorHarness(undefined, [], [], [], {
			themeFg: createMarkingThemeFg(new Set()),
		});
		harness.type('/side --system-prompt "be terse" go');
		assert.ok(harness.renderRaw().includes(`${colored("syntaxString", '"be terse"')} go`));
	});

	test("keeps the inverse-video cursor intact inside a colored token", async () => {
		const harness = await createEditorHarness(undefined, [], [], [], {
			themeFg: createMarkingThemeFg(new Set()),
		});
		harness.type("/side --thinking");
		harness.moveCursorLeft(3);
		const rendered = harness.renderRaw();
		const expected = `${colored("syntaxType", "--think")}${CURSOR_OPEN}i${CURSOR_CLOSE}${colored("syntaxType", "ng")}`;
		assert.ok(
			rendered.includes(expected),
			`Expected the colored token to split cleanly around the cursor.\nRendered:\n${JSON.stringify(rendered)}`,
		);
	});

	test("keeps coloring across word-wrapped layout chunks", async () => {
		const harness = await createEditorHarness(undefined, [], [], [], {
			themeFg: createMarkingThemeFg(new Set()),
		});
		harness.type("/side --system-prompt averyveryverylongpromptvalue123456 fix it");
		const rendered = harness.renderRaw(24);
		const valueFragments = rendered.split(SGR_OPEN.syntaxString).length - 1;
		assert.ok(
			valueFragments >= 2,
			`Expected the wrapped value to stay colored on every visual line.\nRendered:\n${JSON.stringify(rendered)}`,
		);
	});

	describe("a command line wrapped over three visual rows", () => {
		// At width 24 Pi wraps this line before "--tools" (column 22) and before "the" (column 42).
		const command = "/side --thinking high --tools read review the plan";
		const firstRow = `${colored("accent", "/side")} ${colored("syntaxType", "--thinking")} ${colored("syntaxString", "high")}`;
		const secondRow = `${colored("syntaxType", "--tools")} ${colored("syntaxString", "read")} review`;

		async function createWrappedHarness(text: string) {
			const harness = await createEditorHarness(undefined, [], [{ name: "read", description: "Read files" }], [], {
				themeFg: createMarkingThemeFg(new Set()),
			});
			harness.editor.setText(text);
			return {
				...harness,
				/** The prompt rows between the editor's borders. */
				rows: () => harness.renderRaw(24).split("\n").slice(1, -1).map((row) => row.trimEnd()),
			};
		}

		test("paints each row's own tokens", async () => {
			const harness = await createWrappedHarness(command);
			assert.deepEqual(harness.rows(), [firstRow, secondRow, `the plan${CURSOR_OPEN} ${CURSOR_CLOSE}`]);
		});

		test("keeps the cursor on its character inside and right after a token on a later row", async () => {
			const harness = await createWrappedHarness(command);
			harness.moveCursorLeft(command.length - command.indexOf("ad review"));
			assert.equal(
				harness.rows()[1],
				`${colored("syntaxType", "--tools")} ${colored("syntaxString", "re")}${CURSOR_OPEN}a${CURSOR_CLOSE}${colored("syntaxString", "d")} review`,
			);
			harness.press("\x1b[C");
			harness.press("\x1b[C");
			assert.equal(
				harness.rows()[1],
				`${colored("syntaxType", "--tools")} ${colored("syntaxString", "read")}${CURSOR_OPEN} ${CURSOR_CLOSE}review`,
			);
		});

		// The harness terminal has 40 rows, so Pi shows at most 12 prompt rows.
		test("paints the visible part when the prompt scrolls into the command line", async () => {
			const harness = await createWrappedHarness([command, ...Array(10).fill("more")].join("\n"));
			assert.deepEqual(harness.rows().slice(0, 3), [secondRow, "the plan", "more"]);
		});

		test("paints nothing once the prompt scrolls past the command line, and paints it again on return", async () => {
			const laterLines = Array(12).fill("/side --tools read");
			const harness = await createWrappedHarness([command, ...laterLines].join("\n"));
			const scrolledPast = harness.rows();
			assert.equal(scrolledPast.length, 12);
			assert.ok(
				!scrolledPast.join("\n").includes("\x1b[38;5;"),
				`Expected only the first line to count as a command.\nRendered:\n${JSON.stringify(scrolledPast)}`,
			);
			for (let step = 0; step < 14; step += 1) harness.press("\x1b[A");
			assert.deepEqual(harness.editor.getCursor(), { line: 0, col: 18 });
			assert.equal(harness.rows()[1], secondRow);
		});

		test("wrapping and cursor movement keep using the raw text after a colored render", async () => {
			const harness = await createWrappedHarness(command);
			const rendered = harness.rows();
			assert.deepEqual(harness.rows(), rendered, "A second render must not paint painted text");
			harness.press("\x1b[A");
			assert.deepEqual(harness.editor.getCursor(), { line: 0, col: 22 + "the plan".length });
			harness.press("\x1b[A");
			assert.deepEqual(harness.editor.getCursor(), { line: 0, col: "the plan".length });
			harness.press("\x1b[B");
			harness.press("\x1b[B");
			harness.type(" now");
			assert.deepEqual(harness.rows(), [firstRow, secondRow, `the plan now${CURSOR_OPEN} ${CURSOR_CLOSE}`]);
		});
	});

	test("leaves non-agent input completely unstyled", async () => {
		const harness = await createEditorHarness(undefined, [], [], [], {
			themeFg: createMarkingThemeFg(new Set()),
		});
		harness.type("hello -m x");
		assert.ok(!harness.renderRaw().includes("\x1b[38;5;"));
	});

	test("uses only the approved theme variables", async () => {
		const usedColors = new Set<string>();
		const harness = await createEditorHarness(
			undefined,
			[{ provider: "openai-codex", id: "gpt-5.6-sol", name: "gpt56s" }],
			[],
			[],
			{ themeFg: createMarkingThemeFg(usedColors) },
		);
		harness.type("/side --continue -m gpt56s fix -t x");
		harness.renderRaw();
		assert.deepEqual([...usedColors].sort(), ["accent", "error", "syntaxString", "syntaxType"]);
	});

	test("autocomplete still opens and applies completions over colored input", async () => {
		const harness = await createEditorHarness(
			undefined,
			[{ provider: "prov", id: "gpt56s" }],
			[],
			[],
			{ themeFg: createMarkingThemeFg(new Set()) },
		);
		harness.type("/side -");
		await harness.waitForAutocomplete();
		harness.press("\t");
		assert.equal(harness.editor.getText(), "/side -m ");
		assert.ok(harness.renderRaw().includes(colored("syntaxType", "-m")));
	});
});
